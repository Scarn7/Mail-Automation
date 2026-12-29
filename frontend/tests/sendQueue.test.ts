import assert from "node:assert/strict";
import test from "node:test";
import {
  getEligibleDrafts,
  runSequentialSendQueue,
} from "../src/services/sendQueue.ts";
import type { EmailDraft, SendState } from "../src/types/allocation.ts";

function makeDraft(email: string, name: string): EmailDraft {
  return {
    email,
    facultyName: name,
    vceId: "VCE100",
    subject: `Subject for ${name}`,
    body: `Body for ${name}`,
    originalSubject: `Subject for ${name}`,
    originalBody: `Body for ${name}`,
    isEdited: false,
    reviewStatus: "reviewed",
  };
}

test("getEligibleDrafts excludes submitted and sending drafts", () => {
  const drafts = [
    makeDraft("a@example.com", "A"),
    makeDraft("b@example.com", "B"),
    makeDraft("c@example.com", "C"),
    makeDraft("d@example.com", "D"),
  ];
  const states: Record<string, SendState> = {
    "a@example.com": { status: "ready" },
    "b@example.com": { status: "sent" },
    "c@example.com": { status: "failed", error: "502" },
    "d@example.com": { status: "sending" },
  };
  const eligible = getEligibleDrafts(drafts, states);
  assert.deepEqual(
    eligible.map((d) => d.email),
    ["a@example.com", "c@example.com"]
  );
});

test("runSequentialSendQueue handles partial failures strictly in order", async () => {
  const drafts = [
    makeDraft("a@example.com", "A"),
    makeDraft("b@example.com", "B"),
    makeDraft("c@example.com", "C"),
  ];
  const order: string[] = [];
  const failed: Array<{ email: string; error: string }> = [];
  const succeeded: string[] = [];

  const summary = await runSequentialSendQueue({
    queue: drafts,
    shouldStop: () => false,
    sendOne: async (draft) => {
      order.push(`start:${draft.email}`);
      if (draft.email === "b@example.com") {
        order.push(`fail:${draft.email}`);
        throw new Error("Graph 403");
      }
      order.push(`ok:${draft.email}`);
    },
    onStartItem: () => {},
    onItemSuccess: (draft) => succeeded.push(draft.email),
    onItemFailure: (draft, err) => failed.push({ email: draft.email, error: err }),
  });

  assert.deepEqual(order, [
    "start:a@example.com",
    "ok:a@example.com",
    "start:b@example.com",
    "fail:b@example.com",
    "start:c@example.com",
    "ok:c@example.com",
  ]);
  assert.deepEqual(succeeded, ["a@example.com", "c@example.com"]);
  assert.deepEqual(failed, [{ email: "b@example.com", error: "Graph 403" }]);
  assert.deepEqual(summary, {
    sent: 2,
    failed: 1,
    stoppedRemaining: 0,
  });
});

test("runSequentialSendQueue stops remaining drafts after current email", async () => {
  const drafts = [
    makeDraft("a@example.com", "A"),
    makeDraft("b@example.com", "B"),
    makeDraft("c@example.com", "C"),
  ];
  let stop = false;
  const succeeded: string[] = [];

  const summary = await runSequentialSendQueue({
    queue: drafts,
    shouldStop: () => stop,
    sendOne: async (draft) => {
      if (draft.email === "a@example.com") {
        stop = true;
      }
    },
    onStartItem: () => {},
    onItemSuccess: (draft) => succeeded.push(draft.email),
    onItemFailure: () => {},
  });

  assert.deepEqual(succeeded, ["a@example.com"]);
  assert.deepEqual(summary, {
    sent: 1,
    failed: 0,
    stoppedRemaining: 2,
  });
});
