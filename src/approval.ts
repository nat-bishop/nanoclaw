import fs from 'fs';
import path from 'path';

import { DATA_DIR, IPC_POLL_INTERVAL } from './config.js';
import { logger } from './logger.js';
import { Channel } from './types.js';

interface ApprovalRequest {
  requestId: string;
  toolName: string;
  toolInput: Record<string, unknown>;
  preview: string;
  timestamp: string;
}

interface PendingApproval {
  requestId: string;
  chatJid: string;
  groupFolder: string;
  timestamp: number;
}

const APPROVAL_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes
const pendingApprovals = new Map<string, PendingApproval>();

// Map chatJid → most recent pending approval (for text-based fallback matching)
const pendingByChat = new Map<string, PendingApproval>();

let approvalWatcherRunning = false;

export interface ApprovalDeps {
  sendButtonsMessage: (
    jid: string,
    body: string,
    buttons: { id: string; text: string }[],
  ) => Promise<void>;
  getChatJidForGroup: (groupFolder: string) => string | undefined;
}

export function startApprovalWatcher(deps: ApprovalDeps): void {
  if (approvalWatcherRunning) return;
  approvalWatcherRunning = true;

  const ipcBaseDir = path.join(DATA_DIR, 'ipc');

  const processApprovals = async () => {
    try {
      const groupFolders = fs.readdirSync(ipcBaseDir).filter((f) => {
        try {
          return (
            fs.statSync(path.join(ipcBaseDir, f)).isDirectory() &&
            f !== 'errors'
          );
        } catch {
          return false;
        }
      });

      for (const groupFolder of groupFolders) {
        const approvalsDir = path.join(ipcBaseDir, groupFolder, 'approvals');
        if (!fs.existsSync(approvalsDir)) continue;

        const reqFiles = fs
          .readdirSync(approvalsDir)
          .filter((f) => f.startsWith('req-') && f.endsWith('.json'));

        for (const file of reqFiles) {
          const filePath = path.join(approvalsDir, file);
          try {
            const request: ApprovalRequest = JSON.parse(
              fs.readFileSync(filePath, 'utf-8'),
            );
            fs.unlinkSync(filePath);

            const chatJid = deps.getChatJidForGroup(groupFolder);
            if (!chatJid) {
              logger.warn(
                { groupFolder, requestId: request.requestId },
                'No chat JID for group, auto-denying approval',
              );
              writeApprovalResponse(
                groupFolder,
                request.requestId,
                'deny',
                'No chat found for group',
              );
              continue;
            }

            const pending: PendingApproval = {
              requestId: request.requestId,
              chatJid,
              groupFolder,
              timestamp: Date.now(),
            };
            pendingApprovals.set(request.requestId, pending);
            pendingByChat.set(chatJid, pending);

            const body = `🔒 *Approval Required*\n\n${request.preview}`;

            try {
              await deps.sendButtonsMessage(chatJid, body, [
                { id: `approve:${request.requestId}`, text: 'Approve' },
                { id: `deny:${request.requestId}`, text: 'Cancel' },
              ]);
            } catch (err) {
              // Buttons failed — fall back to text
              logger.warn({ err }, 'Buttons failed, sending text fallback');
              await deps.sendButtonsMessage(
                chatJid,
                `${body}\n\nReply *yes* to approve or *no* to cancel.`,
                [],
              );
            }

            logger.info(
              { requestId: request.requestId, chatJid, tool: request.toolName },
              'Approval request sent to user',
            );
          } catch (err) {
            logger.error({ err, file }, 'Error processing approval request');
          }
        }
      }
    } catch (err) {
      logger.error({ err }, 'Error in approval watcher');
    }

    // Clean up timed-out approvals
    const now = Date.now();
    for (const [requestId, pending] of pendingApprovals) {
      if (now - pending.timestamp > APPROVAL_TIMEOUT_MS) {
        writeApprovalResponse(
          pending.groupFolder,
          requestId,
          'deny',
          'Approval timed out',
        );
        pendingApprovals.delete(requestId);
        if (pendingByChat.get(pending.chatJid)?.requestId === requestId) {
          pendingByChat.delete(pending.chatJid);
        }
        logger.info({ requestId }, 'Approval timed out, auto-denied');
      }
    }

    setTimeout(processApprovals, IPC_POLL_INTERVAL);
  };

  processApprovals();
}

function writeApprovalResponse(
  groupFolder: string,
  requestId: string,
  decision: 'approve' | 'deny',
  reason?: string,
): void {
  const approvalsDir = path.join(DATA_DIR, 'ipc', groupFolder, 'approvals');
  fs.mkdirSync(approvalsDir, { recursive: true });
  const filePath = path.join(approvalsDir, `res-${requestId}.json`);
  const tmpPath = filePath + '.tmp';
  fs.writeFileSync(tmpPath, JSON.stringify({ requestId, decision, reason }));
  fs.renameSync(tmpPath, filePath);
}

/**
 * Handle a button response from WhatsApp.
 * Called when a user taps an Approve/Cancel button.
 */
export function handleButtonResponse(buttonId: string): void {
  const match = buttonId.match(/^(approve|deny):(.+)$/);
  if (!match) return;

  const [, action, requestId] = match;
  const pending = pendingApprovals.get(requestId);
  if (!pending) {
    logger.warn({ buttonId }, 'Button response for unknown/expired approval');
    return;
  }

  const decision = action === 'approve' ? 'approve' : 'deny';
  writeApprovalResponse(
    pending.groupFolder,
    requestId,
    decision as 'approve' | 'deny',
  );
  pendingApprovals.delete(requestId);
  if (pendingByChat.get(pending.chatJid)?.requestId === requestId) {
    pendingByChat.delete(pending.chatJid);
  }
  logger.info({ requestId, decision }, 'Approval response written');
}

/**
 * Handle a text reply that might be an approval response.
 * Matches "yes"/"approve"/"1" as approve, "no"/"cancel"/"2" as deny.
 */
export function handleTextApproval(chatJid: string, text: string): boolean {
  const pending = pendingByChat.get(chatJid);
  if (!pending) return false;

  const normalized = text.trim().toLowerCase();
  let decision: 'approve' | 'deny' | null = null;

  if (
    ['yes', 'y', 'approve', '1', 'ok', 'send', 'send it', 'do it'].includes(
      normalized,
    )
  ) {
    decision = 'approve';
  } else if (
    ['no', 'n', 'cancel', '2', 'deny', 'stop', 'dont', "don't"].includes(
      normalized,
    )
  ) {
    decision = 'deny';
  }

  if (!decision) return false;

  writeApprovalResponse(pending.groupFolder, pending.requestId, decision);
  pendingApprovals.delete(pending.requestId);
  pendingByChat.delete(chatJid);
  logger.info(
    { requestId: pending.requestId, decision, chatJid },
    'Text approval response',
  );
  return true;
}
