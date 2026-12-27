import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TestNode, installTestDom } from "./testDom";
import { MessageMarkdown, settledCut, type MarkdownBlock } from "./TranscriptView";

/** Characters handed to the Markdown parser, counted through the real parser. */
const parsed = vi.hoisted(() => ({ chars: 0 }));
vi.mock("react-markdown", async (importOriginal) => {
  const real = await importOriginal<typeof import("react-markdown")>();
  const Counted: typeof real.default = (props) => {
    parsed.chars += props.children?.length ?? 0;
    return real.default(props);
  };
  return { ...real, default: Counted };
});

/** Replies with the constructs that reach across blank lines, or that a line still being written can change. */
const REPLIES: Record<string, string> = {
  prose: "A first paragraph with `code`, **bold** and a [link](https://example.com).\n\nA second one\nover two lines.\n\n## A heading\n\nSetext heading\n---\n\n***\n\nLast words.",
  "tight and loose lists": "- one\n- two\n\nBetween.\n\n- loose one\n\n- loose two\n\n  with a second paragraph\n\n- loose three\n\nAfter.\n\n* another list\n+ and a third",
  "numbered list": "1. first\n\n2. second\n3. third\n\n2 is not an item here\n\n7. seven\n8. eight\n\n-\n  an item that began empty",
  "nested list": "- parent\n  - child\n\n    ```sh\n    echo nested\n\n    echo more\n    ```\n\n  - second child\n- [ ] to do\n- [x] done\n\nAfter the list.\n\n```ts\nconst outside = 1;\n```",
  "code blocks": "```ts\nconst a = 1;\n\nconst b = 2;\n```\n\nBetween.\n\n~~~\nplain\n\n```\nnot a fence\n~~~\n\n````md\n```js\ninner\n```\n\nstill inside\n````\n\n    indented code\n\n    after a blank line\n\nAfter.",
  "tab-indented code before a numbered list": "Before.\n\n\tcode\n\n1. not a list after tab code\n2. second line\n\nAfter the paragraph.\n\n1. a real list\n2. second item",
  "unclosed fence": "Before.\n\n```py\nprint(1)\n\nprint(2)\n\n# not a heading\n- not a list",
  "fence in a list item ended by the item": "- item\n\n  ```\n  inside the item\n\nUnindented text ends the item and its fence.\n\n```\na real fence\n\nwith a blank line\n```\n\nAfter.",
  "containers that end with something unclosed": "> ```\n> code in a quote\n\nAfter the quote.\n\n- a\n\n      indented code in an item\n\nAfter the item.\n\n1. one\n   ~~~\n   open\n\n\n\nAfter two blank lines.\n\n> - deep\n>\n>   ```\n>   open\n>\n\nEnd.",
  "block quotes": "> quoted\n> second line\nlazy line\n\n> another quote\n>\n> with two paragraphs\n\n> - a list\n> - in a quote\n>\n> ```\n> code in a quote\n> ```\n\nAfter.",
  tables: "Before the table\n| Part | State |\n|---|:-:|\n| one | ok |\n| two | ~~no~~ |\nthis line is a row\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\nAfter.",
  "html is skipped": "Before.\n\n<div>\n\nInside a div.\n\n</div>\n\n<pre>\nkept together\n\nacross a blank line\n</pre>\n\n<!-- a comment\n\nover a blank line -->\n\nAfter.",
  "a line that changes meaning as it is written": "A paragraph\n#not-a-heading\n\nAnother\n``` `not a fence`\n\n[Note]: remember to restart the server.\n\n1. one\n\n2. two\n\nfoo\n- bar\n\nText\n===\n\n| not | a table |\n\nEnd.",
  "reference links": "See [the guide][guide] and [another].\n\nA paragraph in between.\n\n- an item\n\n[guide]: https://example.com/guide \"The guide\"\n[another]: https://example.com/other\n\nAfter the definitions, [guide] again.",
  footnotes: "A claim.[^one] Another.[^two]\n\nA paragraph in between.\n\n[^one]: The first note.\n\n    Its second paragraph.\n\n[^two]: The second note.\n\nAfter.",
  "windows line endings": "First.\r\n\r\n- a\r\n- b\r\n\r\n```\r\ncode\r\n\r\nmore\r\n```\r\n\r\nLast.",
  "blank lines around": "\n\n  \nStarts late.\n\n\n\nMiddle.\n\n   \n\nEnd.\n\n\n",
};

let container: TestNode;
let streamed: Root;
let fresh: Root;
let streamedBox: TestNode;
let freshBox: TestNode;
let freshCount = 0;

beforeEach(() => {
  ({ container } = installTestDom(new Map()));
  streamedBox = container.appendChild(container.ownerDocument.createElement("div"));
  freshBox = container.appendChild(container.ownerDocument.createElement("div"));
  streamed = createRoot(streamedBox as unknown as Element);
  fresh = createRoot(freshBox as unknown as Element);
});

afterEach(() => {
  act(() => { streamed.unmount(); fresh.unmount(); });
  vi.unstubAllGlobals();
});

/** The drawn tree as text, with every text node kept apart: two trees that print the same are the same DOM. */
function print(node: TestNode): string {
  if (node.nodeType === 3) return JSON.stringify(node.nodeValue);
  const attributes = [...node.attributes].sort().map(([name, value]) => ` ${name}=${JSON.stringify(value)}`).join("");
  return `<${node.tagName}${attributes}>${node.childNodes.map(print).join("")}</${node.tagName}>`;
}

const stream = (text: string, live = true) => act(() => streamed.render(<MessageMarkdown text={text} live={live} />));

/** What a finished message with this text draws: one parse, on a new mount. */
function whole(text: string): string {
  act(() => fresh.render(<MessageMarkdown key={freshCount++} text={text} live={false} />));
  return print(freshBox);
}

/** Streams `text` in steps and checks every frame against a whole parse of the same text. */
function streamAndCompare(text: string, step: (at: number) => number) {
  for (let at = 0; at < text.length;) {
    at = Math.min(text.length, at + step(at));
    stream(text.slice(0, at));
    const drawn = print(streamedBox);
    const expected = whole(text.slice(0, at));
    if (drawn === expected) continue;
    // The whole trees are too long to read: say where they part.
    let same = 0;
    while (drawn[same] === expected[same]) same++;
    expect.fail(`After ${JSON.stringify(text.slice(0, at))} the streamed reply draws ${JSON.stringify(drawn.slice(Math.max(0, same - 60), same + 80))} where a whole parse draws ${JSON.stringify(expected.slice(Math.max(0, same - 60), same + 80))}`);
  }
  stream(text, false);
  expect(print(streamedBox)).toBe(whole(text));
}

function seeded(seed: number) {
  let state = seed >>> 0;
  return () => ((state = (state * 1664525 + 1013904223) >>> 0) / 4294967296);
}

describe("a reply drawn while it is written", () => {
  for (const [name, text] of Object.entries(REPLIES)) {
    it(`draws what one whole parse draws at every character: ${name}`, () => {
      streamAndCompare(text, () => 1);
    });
  }

  it("draws what one whole parse draws when text arrives in uneven bursts", () => {
    const text = Object.values(REPLIES).filter((reply) => !/^\[\^?\w+\]:/m.test(reply)).join("\n\n");
    for (const seed of [1, 2, 3]) {
      const random = seeded(seed);
      act(() => streamed.render(null));
      streamAndCompare(text, () => (random() < 0.05 ? 400 : 1) + Math.floor(random() * 30));
    }
  }, 30_000);

  it("draws what one whole parse draws for lines put together at random", () => {
    const lines = ["", "", "", "text", "more text", "  indented text", "    deep text", "- item", "  - nested", "* star", "1. one", "2. two", "3) paren",
      "> quote", "> - quoted item", ">", "```", "```ts", "  ```", "~~~", "# heading", "#", "---", "===", "| a | b |", "|---|---|", "<div>", "</div>",
      "<!--", "-->", "<pre>", "</pre>", "\tcode", "-", "+ plus", "[link](/x) and `code`", "**bold** _em_", "   ", "10. ten", "- [ ] task", "\\"];
    const random = seeded(Number(process.env.MARKDOWN_SEED ?? 11));
    for (let reply = 0; reply < Number(process.env.MARKDOWN_REPLIES ?? 60); reply++) {
      const text = Array.from({ length: 4 + Math.floor(random() * 12) }, () => lines[Math.floor(random() * lines.length)]).join("\n");
      act(() => streamed.render(null));
      streamAndCompare(text, () => 1);
    }
  }, 30_000);

  it("parses a long reply a few times over, not once per frame", () => {
    const section = [REPLIES.prose, REPLIES["tight and loose lists"], REPLIES["code blocks"], REPLIES.tables].join("\n\n");
    const text = Array.from({ length: 16 }, () => section).join("\n\n");
    parsed.chars = 0;
    for (let at = 16; at < text.length; at += 16) stream(text.slice(0, at));
    stream(text, false);
    expect(text.length).toBeGreaterThan(9000);
    // Parsing the whole reply on each of these frames would come to about 300 times its length.
    if (process.env.SHOW_PARSED) console.log("parsed/length", parsed.chars / text.length, text.length);
    expect(parsed.chars / text.length).toBeLessThan(12);
    expect(print(streamedBox)).toBe(whole(text));
  });

  it("keeps the elements already drawn when a block is set aside and when the reply ends", () => {
    const text = "First paragraph.\n\nSecond paragraph.\n\n```\ncode\n```\n\nLast paragraph.";
    stream(text.slice(0, 10));
    const first = streamedBox.childNodes[0]!;
    for (let at = 11; at <= text.length; at++) stream(text.slice(0, at));
    const drawn = [...streamedBox.childNodes];
    expect(drawn[0]).toBe(first);
    stream(text, false);
    expect(streamedBox.childNodes).toEqual(drawn);
    streamedBox.childNodes.forEach((node, index) => expect(node).toBe(drawn[index]));
  });

  it("keeps the pieces when the stream drops and the reply comes back longer, not live", () => {
    const text = REPLIES["code blocks"]!;
    for (let at = 8; at < 60; at += 8) stream(text.slice(0, at));
    const first = streamedBox.childNodes[0]!;
    stream(text.slice(0, 200), false);
    expect(streamedBox.childNodes[0]).toBe(first);
    expect(print(streamedBox)).toBe(whole(text.slice(0, 200)));
    stream(text, true);
    expect(print(streamedBox)).toBe(whole(text));
  });

  it("goes back to one whole parse when a definition arrives while the reply is not live", () => {
    const text = REPLIES["reference links"]!;
    const cut = text.indexOf("[guide]:");
    for (let at = 10; at < cut; at += 10) stream(text.slice(0, at));
    stream(text, false);
    expect(print(streamedBox)).toBe(whole(text));
  });

  it("starts again and cuts incrementally when text is replaced after a whole-parse fallback", () => {
    // First stream a reply with link definitions so the mounted instance falls back to whole-message parsing.
    for (let at = 10; at < REPLIES["reference links"]!.length; at += 10) {
      stream(REPLIES["reference links"]!.slice(0, at));
    }
    stream(REPLIES["reference links"]!);
    expect(print(streamedBox)).toBe(whole(REPLIES["reference links"]!));

    // Now replace the text on the same mounted instance with a long multi-block reply and verify incremental cutting resumes.
    const section = [REPLIES.prose, REPLIES["tight and loose lists"], REPLIES.tables].join("\n\n");
    const longReply = Array.from({ length: 12 }, () => section).join("\n\n");
    parsed.chars = 0;
    stream(longReply.slice(0, 24));
    const firstBlock = streamedBox.childNodes[0]!;
    for (let at = 40; at < longReply.length; at += 16) stream(longReply.slice(0, at));
    stream(longReply, false);
    expect(streamedBox.childNodes[0]).toBe(firstBlock);
    expect(parsed.chars / longReply.length).toBeLessThan(12);
    expect(print(streamedBox)).toBe(whole(longReply));

    stream("Short.", false);
    expect(print(streamedBox)).toBe(whole("Short."));
  });

  it("keeps cutting later blocks after skipping one context-sensitive cut", () => {
    const tail = Array.from({ length: 16 }, (_, index) => `Paragraph ${index} with **bold** and \`code\`.`).join("\n\n");
    const text = `\tcode\n\n1. after tab code\n\n${tail}`;
    parsed.chars = 0;
    for (let at = 12; at < text.length; at += 12) stream(text.slice(0, at));
    stream(text, false);
    expect(parsed.chars / text.length).toBeLessThan(12);
    expect(print(streamedBox)).toBe(whole(text));
  });

  it("keeps cutting later blocks after a line that briefly looks like a link definition", () => {
    const tail = Array.from({ length: 16 }, () => [REPLIES.prose, REPLIES["tight and loose lists"], REPLIES.tables].join("\n\n")).join("\n\n");
    const text = `Opening context mentioning [Note].\n\n[Note]: remember to restart the server after changing configuration.\n\n${tail}`;
    parsed.chars = 0;
    // Step directly onto "[Note]: remember" so the transient link-definition parse is hit mid-stream.
    const transientEnd = text.indexOf("[Note]: remember") + "[Note]: remember".length;
    for (let at = 12; at < transientEnd; at += 12) stream(text.slice(0, at));
    stream(text.slice(0, transientEnd));
    expect(print(streamedBox)).toBe(whole(text.slice(0, transientEnd)));
    for (let at = transientEnd + 4; at < text.length; at += 16) stream(text.slice(0, at));
    stream(text, false);
    expect(text.length).toBeGreaterThan(6000);
    expect(parsed.chars / text.length).toBeLessThan(12);
    expect(print(streamedBox)).toBe(whole(text));
  });

  it("delays splitting off the newest block while a selection lies inside it, then settles it once a later block starts", () => {
    const boxRef = { current: streamedBox as unknown as HTMLElement };
    const renderWithRef = (value: string, live = true) =>
      act(() => streamed.render(<MessageMarkdown text={value} live={live} containerRef={boxRef} />));

    renderWithRef("First.\n\nSecond with **bold** text.");
    const secondParagraph = streamedBox.children[1]!;
    const boldNode = secondParagraph.children[0]!;
    expect(boldNode.tagName).toBe("STRONG");

    let selectedNode: TestNode | null = boldNode;
    Object.assign(container.ownerDocument, {
      getSelection: () => selectedNode
        ? { isCollapsed: false, anchorNode: selectedNode, focusNode: selectedNode }
        : { isCollapsed: true, anchorNode: null, focusNode: null },
    });

    // Completing the second paragraph's line would normally move it into a new piece; active selection holds the cut.
    renderWithRef("First.\n\nSecond with **bold** text.\n");
    expect(streamedBox.children[1]).toBe(secondParagraph);
    expect(streamedBox.children[1]!.children[0]).toBe(boldNode);

    // Once a third paragraph completes its line, cutting before the third paragraph leaves the second paragraph in place.
    renderWithRef("First.\n\nSecond with **bold** text.\n\nThird paragraph.\n\nFourth paragraph.\n");
    expect(streamedBox.children[1]).toBe(secondParagraph);
    expect(streamedBox.children[1]!.children[0]).toBe(boldNode);

    selectedNode = null;
    renderWithRef("First.\n\nSecond with **bold** text.\n\nThird paragraph.\n\nFourth paragraph.\n", false);
    expect(streamedBox.children[1]).toBe(secondParagraph);
    expect(print(streamedBox)).toBe(whole("First.\n\nSecond with **bold** text.\n\nThird paragraph.\n\nFourth paragraph.\n"));
  });

  it("continues splitting incrementally during Select All or selections anchored outside the moving block", () => {
    const boxRef = { current: streamedBox as unknown as HTMLElement };
    const renderWithRef = (value: string, live = true) =>
      act(() => streamed.render(<MessageMarkdown text={value} live={live} containerRef={boxRef} />));

    // Select All anchors on an outer container (such as document.body or the prose container), not inside a trailing block,
    // even though containsNode(_, true) would report overlap with every block.
    Object.assign(container.ownerDocument, {
      getSelection: () => ({
        isCollapsed: false,
        anchorNode: container,
        focusNode: container,
        containsNode: () => true,
      }),
    });

    const section = [REPLIES.prose, REPLIES["tight and loose lists"], REPLIES.tables].join("\n\n");
    const longReply = Array.from({ length: 12 }, () => section).join("\n\n");
    parsed.chars = 0;
    for (let at = 16; at < longReply.length; at += 16) renderWithRef(longReply.slice(0, at));
    renderWithRef(longReply, false);
    expect(parsed.chars / longReply.length).toBeLessThan(12);
    expect(print(streamedBox)).toBe(whole(longReply));
  });

  it("parses a message that was never live once, whole", () => {
    parsed.chars = 0;
    stream(REPLIES.prose!, false);
    expect(parsed.chars).toBe(REPLIES.prose!.length);
  });
});

describe("where a growing reply can be cut", () => {
  const block = (type: string, offset: number, children?: MarkdownBlock[]): MarkdownBlock =>
    ({ type, position: { start: { offset } }, ...(children ? { children } : {}) });

  it("cuts at the start of the last block's line once that line has ended", () => {
    const text = "One.\n\n  Two.\nmore";
    expect(settledCut(text, [block("paragraph", 0), block("paragraph", 8)])).toBe(6);
    expect(settledCut("One.\r\n \r\nTwo.\r\n", [block("paragraph", 0), block("paragraph", 9)])).toBe(9);
  });

  it("cuts only after a blank line and past minCut", () => {
    expect(settledCut("# One\nTwo.\n", [block("heading", 0), block("paragraph", 6)])).toBe(0);
    expect(settledCut("One.\n\n# Two\nThree.\n", [block("paragraph", 0), block("heading", 6), block("paragraph", 12)])).toBe(6);
    expect(settledCut("One.\n\n# Two\n", [block("paragraph", 0), block("heading", 6)], 7)).toBe(0);
    expect(settledCut("One.\n\n# Two\n\nThree.\n", [block("paragraph", 0), block("heading", 6), block("paragraph", 13)], 7)).toBe(13);
  });

  it("waits while the last block's first line is still being written", () => {
    expect(settledCut("1. a\n\n2", [block("list", 0), block("paragraph", 6)])).toBe(0);
    expect(settledCut("One.\n\nTwo.\n\nThr", [block("paragraph", 0), block("paragraph", 6), block("paragraph", 12)])).toBe(6);
  });

  it("does not cut a single block, or blocks without positions", () => {
    expect(settledCut("One.\n", [block("paragraph", 0)])).toBe(0);
    expect(settledCut("One.\n\nTwo.\n", [block("paragraph", 0), { type: "paragraph" }])).toBe(0);
  });

  it("holds cutting while a definition is in the last block and disables it once a later block follows", () => {
    expect(settledCut("a\n\n[x]: /y\n", [block("paragraph", 0), block("definition", 3)])).toBe(-1);
    expect(settledCut("a\n\n> [^n]: y\n", [block("paragraph", 0), block("blockquote", 3, [block("footnoteDefinition", 5)])])).toBe(-1);
    expect(settledCut("[x]: /y\n\nb\n", [block("definition", 0), block("paragraph", 9)])).toBeNull();
    expect(settledCut("> [^n]: y\n\nb\n", [block("blockquote", 0, [block("footnoteDefinition", 2)]), block("paragraph", 11)])).toBeNull();
  });
});
