import assert from "node:assert/strict";
import test from "node:test";

import {
  isGroupReviewMention,
  parseGroupReviewControl,
  parseGroupReviewPrUrl,
  parseGroupReviewPrUrls,
  parsePrivateGroupReviewCommand,
  formatWaitingForMaintainerVerdict
} from "../src/telegram/group-review.ts";

test("parses a GitHub PR URL without fetching it", () => {
  assert.deepEqual(parseGroupReviewPrUrl("Please review https://github.com/TrusTrove/TrusTrove-contract/pull/534."), {
    repository: "TrusTrove/TrusTrove-contract",
    pullRequestNumber: 534
  });
  assert.equal(parseGroupReviewPrUrl("https://github.com/owner/repo/issues/4"), null);
  assert.deepEqual(parseGroupReviewPrUrls("https://github.com/owner/repo/pull/4 https://github.com/owner/repo/pull/5 https://github.com/owner/repo/pull/4"), [
    { repository: "owner/repo", pullRequestNumber: 4 },
    { repository: "owner/repo", pullRequestNumber: 5 }
  ]);
});

test("falls back to the explicit bot username when the mention entity is malformed", () => {
  const text = "@MergeKeeperBot https://github.com/owner/repo/pull/4";
  assert.equal(isGroupReviewMention(text, [{ type: "mention", offset: 0, length: 15 }], "MergeKeeperBot"), true);
  assert.equal(isGroupReviewMention(text, [{ type: "mention", offset: 0, length: 11 }], "MergeKeeperBot"), true);
});

test("accepts the explicit bot username when Telegram omits mention entities", () => {
  assert.equal(isGroupReviewMention("@MergeKeeperBot https://github.com/owner/repo/pull/4", null, "MergeKeeperBot"), true);
  assert.equal(isGroupReviewMention("@DifferentBot https://github.com/owner/repo/pull/4", null, "MergeKeeperBot"), false);
});

test("parses private per-group enablement commands", () => {
  assert.deepEqual(parsePrivateGroupReviewCommand("/group_reviews enable -100123456"), { enabled: true, chatId: -100123456 });
  assert.deepEqual(parsePrivateGroupReviewCommand("/group_reviews disable -100123456"), { enabled: false, chatId: -100123456 });
  assert.equal(parsePrivateGroupReviewCommand("/group_reviews enable"), null);
});

test("parses the short in-group enablement command", () => {
  assert.deepEqual(parseGroupReviewControl("/mergekeeper-on"), { enabled: true });
  assert.deepEqual(parseGroupReviewControl("/mergekeeper-on@MergeKeeperBot"), { enabled: true });
  assert.deepEqual(parseGroupReviewControl("/mergekeeper_on"), { enabled: true });
  assert.deepEqual(parseGroupReviewControl("/mergekeeper_off"), { enabled: false });
});

test("keeps maintainer-decision verdict text free of duplicate PR headings", () => {
  assert.equal(
    formatWaitingForMaintainerVerdict("example-org/example-repo", 73, "missing_linked_issue"),
    "No linked issue was found. The PR remains open and is waiting for the maintainer's decision."
  );
});
