import assert from "node:assert/strict";
import test from "node:test";

import {
  isGroupReviewMention,
  parseGroupReviewPrUrl,
  parsePrivateGroupReviewCommand
} from "../src/telegram/group-review.ts";

test("parses a GitHub PR URL without fetching it", () => {
  assert.deepEqual(parseGroupReviewPrUrl("Please review https://github.com/TrusTrove/TrusTrove-contract/pull/534."), {
    repository: "TrusTrove/TrusTrove-contract",
    pullRequestNumber: 534
  });
  assert.equal(parseGroupReviewPrUrl("https://github.com/owner/repo/issues/4"), null);
});

test("requires the exact Telegram mention entity", () => {
  const text = "@MergeKeeperBot https://github.com/owner/repo/pull/4";
  assert.equal(isGroupReviewMention(text, [{ type: "mention", offset: 0, length: 15 }], "MergeKeeperBot"), true);
  assert.equal(isGroupReviewMention(text, [{ type: "mention", offset: 0, length: 11 }], "MergeKeeperBot"), false);
});

test("parses private per-group enablement commands", () => {
  assert.deepEqual(parsePrivateGroupReviewCommand("/group_reviews enable -100123456"), { enabled: true, chatId: -100123456 });
  assert.deepEqual(parsePrivateGroupReviewCommand("/group_reviews disable -100123456"), { enabled: false, chatId: -100123456 });
  assert.equal(parsePrivateGroupReviewCommand("/group_reviews enable"), null);
});
