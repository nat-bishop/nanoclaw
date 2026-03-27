import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

const APPROVALS_DIR = '/workspace/ipc/approvals';
const POLL_INTERVAL_MS = 1000;
const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes

interface ApprovalRequest {
  requestId: string;
  toolName: string;
  toolInput: Record<string, unknown>;
  preview: string;
  timestamp: string;
}

interface ApprovalResponse {
  requestId: string;
  decision: 'approve' | 'deny';
  reason?: string;
  updatedInput?: Record<string, unknown>;
}

export function formatPreview(
  toolName: string,
  input: Record<string, unknown>,
): string {
  // Gmail tools
  if (toolName === 'mcp__gmail__send_email') {
    const to = Array.isArray(input.to) ? input.to.join(', ') : input.to;
    const body = String(input.body || '').slice(0, 200);
    return `Send email\nTo: ${to}\nSubject: ${input.subject || '(none)'}\n\n${body}${String(input.body || '').length > 200 ? '...' : ''}`;
  }
  if (toolName === 'mcp__gmail__delete_email') {
    return `Delete email (ID: ${input.messageId || input.id || 'unknown'})`;
  }
  if (toolName === 'mcp__gmail__batch_delete_emails') {
    return `Batch delete emails (IDs: ${Array.isArray(input.messageIds) ? input.messageIds.length + ' emails' : 'unknown'})`;
  }
  if (toolName === 'mcp__gmail__batch_modify_emails') {
    return `Batch modify emails\nIDs: ${Array.isArray(input.messageIds) ? input.messageIds.length + ' emails' : 'unknown'}\nModification: ${JSON.stringify(input.addLabelIds || input.removeLabelIds || {})}`;
  }
  if (toolName === 'mcp__gmail__modify_email') {
    return `Modify email (ID: ${input.messageId || input.id || 'unknown'})\nChanges: ${JSON.stringify(input.addLabelIds || input.removeLabelIds || {})}`;
  }
  if (toolName === 'mcp__gmail__delete_label') {
    return `Delete label: ${input.labelId || input.name || 'unknown'}`;
  }
  if (
    toolName === 'mcp__gmail__create_filter' ||
    toolName === 'mcp__gmail__create_filter_from_template'
  ) {
    return `Create email filter\nCriteria: ${JSON.stringify(input.criteria || input, null, 2).slice(0, 300)}`;
  }
  if (toolName === 'mcp__gmail__delete_filter') {
    return `Delete email filter (ID: ${input.filterId || input.id || 'unknown'})`;
  }

  // Calendar tools
  if (toolName === 'mcp__google-calendar__create-event') {
    const event = (input.event as Record<string, unknown>) || input;
    const summary = event.summary || input.summary || '(untitled)';
    const start = event.start || input.start || '';
    const attendees = event.attendees || input.attendees;
    let preview = `Create event: ${summary}`;
    if (start) preview += `\nWhen: ${JSON.stringify(start)}`;
    if (Array.isArray(attendees) && attendees.length > 0) {
      preview += `\nAttendees: ${attendees.map((a: Record<string, unknown>) => a.email || a).join(', ')}`;
    }
    return preview;
  }
  if (toolName === 'mcp__google-calendar__update-event') {
    return `Update event (ID: ${input.eventId || 'unknown'})\nChanges: ${JSON.stringify(input.event || input, null, 2).slice(0, 300)}`;
  }
  if (toolName === 'mcp__google-calendar__delete-event') {
    return `Delete event (ID: ${input.eventId || 'unknown'})`;
  }
  if (toolName === 'mcp__google-calendar__respond-to-event') {
    return `RSVP to event (ID: ${input.eventId || 'unknown'})\nResponse: ${input.response || input.status || 'unknown'}`;
  }

  // Default: show raw input truncated
  const raw = JSON.stringify(input, null, 2);
  return `${toolName}\n${raw.slice(0, 400)}${raw.length > 400 ? '...' : ''}`;
}

function writeApprovalRequest(request: ApprovalRequest): void {
  const filePath = path.join(APPROVALS_DIR, `req-${request.requestId}.json`);
  const tmpPath = filePath + '.tmp';
  fs.writeFileSync(tmpPath, JSON.stringify(request));
  fs.renameSync(tmpPath, filePath);
}

function pollForApprovalResponse(
  requestId: string,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<ApprovalResponse> {
  const responsePath = path.join(APPROVALS_DIR, `res-${requestId}.json`);

  return new Promise((resolve, reject) => {
    const startTime = Date.now();

    const check = () => {
      if (signal?.aborted) {
        reject(new Error('Approval polling aborted'));
        return;
      }

      if (Date.now() - startTime > timeoutMs) {
        resolve({
          requestId,
          decision: 'deny',
          reason: 'Approval timed out (no response within 5 minutes)',
        });
        return;
      }

      try {
        if (fs.existsSync(responsePath)) {
          const data = JSON.parse(fs.readFileSync(responsePath, 'utf-8'));
          fs.unlinkSync(responsePath); // clean up
          resolve(data as ApprovalResponse);
          return;
        }
      } catch {
        // File may be partially written; retry on next poll
      }

      setTimeout(check, POLL_INTERVAL_MS);
    };

    check();
  });
}

export async function canUseTool(
  toolName: string,
  input: Record<string, unknown>,
  options: { signal?: AbortSignal },
): Promise<
  | { behavior: 'allow'; updatedInput: Record<string, unknown> }
  | { behavior: 'deny'; message: string }
> {
  const requestId = crypto.randomUUID();
  const preview = formatPreview(toolName, input);

  writeApprovalRequest({
    requestId,
    toolName,
    toolInput: input,
    preview,
    timestamp: new Date().toISOString(),
  });

  const response = await pollForApprovalResponse(
    requestId,
    options.signal,
    DEFAULT_TIMEOUT_MS,
  );

  if (response.decision === 'approve') {
    return {
      behavior: 'allow',
      updatedInput: response.updatedInput ?? input,
    };
  }
  return {
    behavior: 'deny',
    message: response.reason ?? 'User denied this action',
  };
}
