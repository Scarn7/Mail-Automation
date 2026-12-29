import type {
  BulkSendSummary,
  EmailDraft,
  SendState,
} from "../types/allocation";

export function getEligibleDrafts(
  orderedDrafts: EmailDraft[],
  sendStates: Record<string, SendState>
): EmailDraft[] {
  return orderedDrafts.filter((draft) => {
    const status = sendStates[draft.email]?.status ?? "ready";
    return status === "ready" || status === "failed";
  });
}

export async function runSequentialSendQueue(options: {
  queue: EmailDraft[];
  sendOne: (draft: EmailDraft) => Promise<void>;
  shouldStop: () => boolean;
  onStartItem: (draft: EmailDraft, index: number, total: number) => void;
  onItemSuccess: (draft: EmailDraft) => void;
  onItemFailure: (draft: EmailDraft, errorMessage: string) => void;
}): Promise<BulkSendSummary> {
  const {
    queue,
    sendOne,
    shouldStop,
    onStartItem,
    onItemSuccess,
    onItemFailure,
  } = options;

  let sent = 0;
  let failed = 0;
  let stoppedRemaining = 0;

  for (let i = 0; i < queue.length; i += 1) {
    if (shouldStop()) {
      stoppedRemaining = queue.length - i;
      break;
    }

    const draft = queue[i];
    onStartItem(draft, i, queue.length);

    try {
      await sendOne(draft);
      sent += 1;
      onItemSuccess(draft);
    } catch (error) {
      failed += 1;
      const message =
        error instanceof Error ? error.message : "Failed to send email.";
      onItemFailure(draft, message);
    }
  }

  return {
    sent,
    failed,
    stoppedRemaining,
  };
}
