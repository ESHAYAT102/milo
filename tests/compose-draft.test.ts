import assert from "node:assert/strict";
import test from "node:test";
import {
  hasDraftContent,
  sameDraft,
  type ComposeDraft,
} from "../src/compose-draft.ts";

const empty: ComposeDraft = {
  from: "me@example.com",
  to: "",
  subject: "",
  attachmentPaths: "",
  body: "",
};

test("only an edited sender counts as draft content", () => {
  assert.equal(hasDraftContent(empty, empty.from), false);
  assert.equal(hasDraftContent(empty, ""), true);
  assert.equal(hasDraftContent({ ...empty, to: " ", body: " \n " }, empty.from), false);
});

test("any filled field makes a draft", () => {
  for (const field of ["to", "subject", "attachmentPaths", "body"] as const) {
    assert.equal(hasDraftContent({ ...empty, [field]: "x" }, empty.from), true, field);
  }
});

test("an edited email no longer matches the one being discarded", () => {
  assert.equal(sameDraft(null, empty), false);
  assert.equal(sameDraft({ ...empty }, empty), true);
  for (const field of Object.keys(empty) as (keyof ComposeDraft)[]) {
    assert.equal(sameDraft({ ...empty, [field]: "x" }, empty), false, field);
  }
});
