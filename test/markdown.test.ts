import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { esc, inlineMd, renderMarkdown } from "../public/markdown.js";

describe("markdown esc", () => {
  it("escapes HTML special characters", () => {
    assert.equal(esc(`<a href="x" data-y='z'>&</a>`), "&lt;a href=&quot;x&quot; data-y=&#39;z&#39;&gt;&amp;&lt;/a&gt;");
    assert.equal(esc(null), "");
    assert.equal(esc(undefined), "");
  });
});

describe("inlineMd emphasis", () => {
  it("handles nested and mixed emphasis properly", () => {
    assert.equal(
      inlineMd("**bold *italic* bold**"),
      "<strong>bold <em>italic</em> bold</strong>",
    );
    assert.equal(
      inlineMd("*italic **bold** italic*"),
      "<em>italic <strong>bold</strong> italic</em>",
    );
    assert.equal(
      inlineMd("***bold and italic***"),
      "<em><strong>bold and italic</strong></em>",
    );
    assert.equal(
      inlineMd("__bold _italic_ bold__"),
      "<strong>bold <em>italic</em> bold</strong>",
    );
    assert.equal(
      inlineMd("_italic __bold__ italic_"),
      "<em>italic <strong>bold</strong> italic</em>",
    );
    assert.equal(
      inlineMd("**bold _italic_ bold** and *italic __bold__ italic*"),
      "<strong>bold <em>italic</em> bold</strong> and <em>italic <strong>bold</strong> italic</em>",
    );
    assert.equal(
      inlineMd("**bold** and **more**"),
      "<strong>bold</strong> and <strong>more</strong>",
    );
  });

  it("respects underscore word boundaries without breaking snake_case", () => {
    assert.equal(inlineMd("snake_case_name"), "snake_case_name");
    assert.equal(inlineMd("foo_bar and MAX_RETRY_COUNT"), "foo_bar and MAX_RETRY_COUNT");
    assert.equal(inlineMd("a__b__c"), "a__b__c");
    assert.equal(inlineMd("_italic_"), "<em>italic</em>");
    assert.equal(inlineMd("(_italic_) and (__bold__)"), "(<em>italic</em>) and (<strong>bold</strong>)");
    assert.equal(inlineMd("**bold_with_underscores**"), "<strong>bold_with_underscores</strong>");
    assert.equal(inlineMd("[my_func](https://example.com/my_func)"), '<a href="https://example.com/my_func" target="_blank" rel="noreferrer">my_func</a>');
  });

  it("leaves unmatched markers, spaced asterisks, and markers in code literal", () => {
    assert.equal(inlineMd("2 * 3 * 4"), "2 * 3 * 4");
    assert.equal(inlineMd("**unclosed bold"), "**unclosed bold");
    assert.equal(inlineMd("`a * b` and `*c*`"), "<code>a * b</code> and <code>*c*</code>");
    assert.equal(inlineMd("**bold `a * b` text**"), "<strong>bold <code>a * b</code> text</strong>");
    assert.equal(inlineMd("``code with `tick` inside``"), "<code>code with `tick` inside</code>");
    assert.equal(inlineMd("\\*escaped\\*"), "*escaped*");
  });

  it("keeps emphasis from corrupting link URLs and supports emphasis inside link labels", () => {
    assert.equal(
      inlineMd("**[link](https://example.com/a*b*c)**"),
      '<strong><a href="https://example.com/a*b*c" target="_blank" rel="noreferrer">link</a></strong>',
    );
    assert.equal(
      inlineMd("[**bold *em***](https://example.com)"),
      '<a href="https://example.com" target="_blank" rel="noreferrer"><strong>bold <em>em</em></strong></a>',
    );
  });
});

describe("inlineMd links, images, and XSS guards", () => {
  it("handles balanced parentheses in link and image URLs", () => {
    assert.equal(
      inlineMd("[Foo](https://en.wikipedia.org/wiki/Foo_(bar))"),
      '<a href="https://en.wikipedia.org/wiki/Foo_(bar)" target="_blank" rel="noreferrer">Foo</a>',
    );
    assert.equal(
      inlineMd("(See [Wiki](https://en.wikipedia.org/wiki/Foo_(bar)))"),
      '(See <a href="https://en.wikipedia.org/wiki/Foo_(bar)" target="_blank" rel="noreferrer">Wiki</a>)',
    );
    assert.equal(
      inlineMd("[Nested](https://example.com/a(b(c))d)"),
      '<a href="https://example.com/a(b(c))d" target="_blank" rel="noreferrer">Nested</a>',
    );
    assert.equal(
      inlineMd("![diagram](https://en.wikipedia.org/wiki/Foo_(bar).png)"),
      '<img src="https://en.wikipedia.org/wiki/Foo_(bar).png" alt="diagram" loading="lazy" />',
    );
    assert.equal(
      inlineMd("![shot](assets/chart_(1).png)", "sess-1"),
      '<img src="/api/sessions/sess-1/asset?ref=assets%2Fchart_(1).png" alt="shot" loading="lazy" />',
    );
  });

  it("escapes query strings and alt text once instead of double-escaping", () => {
    assert.equal(
      inlineMd("[q](https://example.com/search?a=1&b=2)"),
      '<a href="https://example.com/search?a=1&amp;b=2" target="_blank" rel="noreferrer">q</a>',
    );
    assert.equal(
      inlineMd("![A & B](https://example.com/img.png?a=1&b=2)"),
      '<img src="https://example.com/img.png?a=1&amp;b=2" alt="A &amp; B" loading="lazy" />',
    );
    assert.equal(
      inlineMd("![A & B](javascript:alert(1))"),
      "A &amp; B",
    );
  });

  it("blocks dangerous schemes including mixed case and control-char obfuscation", () => {
    for (const bad of [
      "javascript:alert(1)",
      "JaVaScRiPt:alert(1)",
      "java\tscript:alert(1)",
      "java\nscript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
      "file:///etc/passwd",
      "custom+scheme:payload",
    ]) {
      const linkHtml = inlineMd(`[click](${bad})`);
      assert.doesNotMatch(linkHtml, /<a\b/i, `link should block ${JSON.stringify(bad)}`);
      const imgHtml = inlineMd(`![alt](${bad})`);
      assert.doesNotMatch(imgHtml, /<img\b/i, `image should block ${JSON.stringify(bad)}`);
    }

    // Raw HTML tags remain escaped.
    assert.equal(
      inlineMd(`<script>alert(1)</script><img src=x onerror=alert(1)>`),
      "&lt;script&gt;alert(1)&lt;/script&gt;&lt;img src=x onerror=alert(1)&gt;",
    );
  });

  it("preserves safe relative and anchor links and session asset resolution", () => {
    assert.equal(inlineMd("[sec](#overview)"), '<a href="#overview">sec</a>');
    assert.equal(inlineMd("[local](./docs/a.md)"), '<a href="./docs/a.md">local</a>');
    assert.equal(inlineMd("[up](../README.md)"), '<a href="../README.md">up</a>');
    assert.equal(inlineMd("[mail](mailto:dev@example.com)"), '<a href="mailto:dev@example.com">mail</a>');
    assert.equal(
      inlineMd("![pic](shot.svg)", "my session"),
      '<img src="/api/sessions/my%20session/asset?ref=shot.svg" alt="pic" loading="lazy" />',
    );
  });
});

describe("renderMarkdown tables and blocks", () => {
  it("parses tables with pipes inside inline code spans and escaped pipes", () => {
    const md = [
      "| Expr | Meaning |",
      "| :--- | ---: |",
      "| `a | b` | union |",
      "| foo \\| bar | escaped pipe |",
      "| `x \\| y` | escaped in code |",
      "| trail \\\\| next col |",
    ].join("\n");

    const html = renderMarkdown(md);
    assert.match(html, /<th>Expr<\/th><th>Meaning<\/th>/);
    assert.match(html, /<tr><td><code>a \| b<\/code><\/td><td>union<\/td><\/tr>/);
    assert.match(html, /<tr><td>foo \| bar<\/td><td>escaped pipe<\/td><\/tr>/);
    assert.match(html, /<tr><td><code>x \| y<\/code><\/td><td>escaped in code<\/td><\/tr>/);
    assert.match(html, /<tr><td>trail \\<\/td><td>next col<\/td><\/tr>/);
    assert.doesNotMatch(html, /:---/);
  });

  it("does not let an unclosed backtick swallow table cell separators", () => {
    const html = renderMarkdown([
      "| Col A | Col B |",
      "| --- | --- |",
      "| `unclosed | ok |",
    ].join("\n"));
    assert.match(html, /<tr><td>`unclosed<\/td><td>ok<\/td><\/tr>/);
  });

  it("does not treat a standalone delimiter line as a table", () => {
    const html = renderMarkdown("| --- | --- |");
    assert.equal(html, "<p>| --- | --- |</p>");
  });

  it("escapes HTML inside table code spans with pipes", () => {
    const md = [
      "| Code | Note |",
      "| --- | --- |",
      "| `<script> | <b>` | safe |",
    ].join("\n");

    const html = renderMarkdown(md);
    assert.match(html, /<td><code>&lt;script&gt; \| &lt;b&gt;<\/code><\/td><td>safe<\/td>/);
    assert.doesNotMatch(html, /<script>/i);
  });

  it("preserves mermaid blocks, callouts, heading comment buttons, badges, readOnly, and composer mounting", () => {
    let mounted = 0;
    const counts = new Map([["Architecture", 2]]);
    const md = [
      "## Architecture",
      "",
      "> [!WARNING] Watch out",
      "> Check **nested *emphasis*** here.",
      "",
      "```mermaid",
      "flowchart LR",
      "  A --> B",
      "```",
      "",
      "- item **one**",
      "  - nested item",
      "",
      "1. first",
    ].join("\n");

    const html = renderMarkdown(md, {
      headingCommentButtons: true,
      annotationCountBySection: counts,
      readOnly: true,
      inlineComposerAnchor: "section: Architecture",
      inlineComposerHtml: '<div class="composer">mount</div>',
      onComposerMounted: () => {
        mounted += 1;
      },
    });

    assert.equal(mounted, 1);
    assert.match(html, /<h2 data-plan-heading="Architecture">.*2 notes.*disabled>Comment<\/button>/);
    assert.match(html, /<div class="composer">mount<\/div>/);
    assert.match(html, /<div class="md-callout warn"><div class="md-callout-title">WARNING<\/div>/);
    assert.match(html, /<strong>nested <em>emphasis<\/em><\/strong>/);
    assert.match(html, /<div class="mermaid-block"><span class="mermaid-badge">mermaid source<\/span><pre><code class="language-mermaid">flowchart LR\n  A --&gt; B<\/code><\/pre><\/div>/);
    assert.match(html, /<ul>\n<li>item <strong>one<\/strong><\/li>\n<li style="margin-left:16px">nested item<\/li>\n<\/ul>/);
    assert.match(html, /<ol>\n<li>first<\/li>\n<\/ol>/);
  });

  it("respects closing fence length for nested backtick blocks", () => {
    const md = [
      "````markdown",
      "```js",
      "const x = 1;",
      "```",
      "````",
    ].join("\n");

    const html = renderMarkdown(md);
    assert.match(html, /<pre><code class="language-markdown">```js\nconst x = 1;\n```<\/code><\/pre>/);
  });
});
