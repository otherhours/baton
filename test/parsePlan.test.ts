import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parsePlan, parseUnifiedDiff } from "../src/parsePlan.ts";

describe("parsePlan", () => {
  it("parses single, multi, text, choice-less, and settled questions in order", () => {
    const md = [
      "# Plan",
      "",
      ":::question",
      "Pick one mode",
      "Context line ![shot](examples/card-after.svg)",
      "- [x] Alpha — already decided",
      "- [ ] Beta",
      "Recommended: Alpha",
      ":::",
      "",
      ":::question-multi",
      "Pick columns",
      "- [ ] id",
      "- [ ] title",
      "- [ ] status",
      "Recommended: id, title and status",
      ":::",
      "",
      ":::question-text",
      "Describe rollback trigger",
      "When should we abort?",
      ":::",
      "",
      ":::question",
      "Choice-less question becomes text",
      ":::",
    ].join("\r\n");

    const parsed = parsePlan(md);
    assert.equal(parsed.warnings.length, 0);
    assert.equal(parsed.questions.length, 4);

    assert.equal(parsed.questions[0].kind, "single");
    assert.equal(parsed.questions[0].settled, true);
    assert.deepEqual(parsed.questions[0].defaultSelected, ["Alpha"]);
    assert.equal(parsed.questions[0].images.length, 1);
    assert.equal(parsed.questions[0].images[0].src, "examples/card-after.svg");
    assert.equal(parsed.questions[0].choices[0].recommended, true);

    assert.equal(parsed.questions[1].kind, "multi");
    assert.deepEqual(parsed.questions[1].recommendedLabels, ["id", "title", "status"]);
    assert.equal(parsed.questions[1].choices.every((c) => c.recommended), true);

    assert.equal(parsed.questions[2].kind, "text");
    assert.equal(parsed.questions[3].kind, "text");
  });

  it("emits a warning for unclosed blocks without swallowing the next block", () => {
    const md = [
      ":::question",
      "Oops unclosed",
      "- [ ] Option A",
      ":::question",
      "Second question",
      "- [ ] Option B",
      ":::",
    ].join("\n");

    const parsed = parsePlan(md);
    assert.equal(parsed.questions.length, 2);
    assert.equal(parsed.warnings.length, 1);
    assert.match(parsed.warnings[0].message, /Unclosed/);
  });

  it("ignores :::question examples inside fenced code blocks", () => {
    const md = [
      "# Docs",
      "",
      "```markdown",
      ":::question",
      "Not a real question",
      "- [ ] Fake A",
      ":::",
      "```",
      "",
      "~~~md",
      ":::question-text",
      "Also not real",
      ":::",
      "~~~",
      "",
      ":::question",
      "Real question",
      "- [ ] Real A",
      ":::",
    ].join("\n");

    const parsed = parsePlan(md);
    assert.equal(parsed.warnings.length, 0);
    assert.equal(parsed.questions.length, 1);
    assert.equal(parsed.questions[0].prompt, "Real question");
    assert.equal(parsed.segments.length, 2);
    assert.equal(parsed.segments[0].type, "markdown");
    assert.match(parsed.segments[0].content, /Not a real question/);
    assert.equal(parsed.segments[1].type, "question");
  });
});

describe("parseUnifiedDiff", () => {
  it("handles renames, binary files, new files, and no-newline markers", () => {
    const diff = [
      "diff --git a/old.ts b/new.ts",
      "similarity index 90%",
      "rename from old.ts",
      "rename to new.ts",
      "index 111..222 100644",
      "--- a/old.ts",
      "+++ b/new.ts",
      "@@ -1,2 +1,2 @@",
      "-const a = 1;",
      "+const a = 2;",
      "\\ No newline at end of file",
      " export { a };",
      "diff --git a/logo.png b/logo.png",
      "new file mode 100644",
      "Binary files /dev/null and b/logo.png differ",
    ].join("\n");

    const files = parseUnifiedDiff(diff);
    assert.equal(files.length, 2);

    assert.equal(files[0].path, "new.ts");
    assert.equal(files[0].oldPath, "old.ts");
    assert.equal(files[0].renamed, true);
    assert.equal(files[0].status, "renamed");
    assert.equal(files[0].lines[1].kind, "del");
    assert.equal(files[0].lines[1].oldLine, 1);
    assert.equal(files[0].lines[2].kind, "add");
    assert.equal(files[0].lines[2].newLine, 1);
    assert.equal(files[0].lines[3].kind, "context");
    assert.equal(files[0].lines[3].newLine, 2);

    assert.equal(files[1].path, "logo.png");
    assert.equal(files[1].binary, true);
  });
});
