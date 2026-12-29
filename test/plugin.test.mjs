import { test } from "node:test"
import assert from "node:assert/strict"

import plugin, {
  DUCKDUCKGO_URL,
  DEFAULT_MAX_RESULTS,
  decodeDuckDuckGoUrl,
  fetchAndSimplify,
  isPrivateAddress,
  normalizeOptions,
  parseResults,
  pickPositiveInt,
  search,
  simplifyHtml,
  toContent,
} from "../dist/index.js"

const SAMPLE_RESULTS = `<!DOCTYPE html><html><body>
  <div class="result">
    <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fpage&amp;rut=abc">Example</a>
    <a class="result__snippet" href="#">Some snippet text.</a>
  </div>
  <div class="result">
    <a class="result__a" href="https://other.org/x">Other</a>
    <a class="result__snippet" href="#">Another snippet.</a>
  </div>
  <div class="result">
    <a class="result__a" href="https://duckduckgo.com/y">Duck home</a>
    <a class="result__snippet" href="#">Duck.</a>
  </div>
</body></html>`

function htmlResponse(html) {
  return {
    ok: true,
    status: 200,
    headers: { get: () => "text/html" },
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(html))
        controller.close()
      },
    }),
  }
}

/** Response with an explicit content-type (or none, when `contentType` is null). */
function typedResponse(text, contentType, opts = {}) {
  const bytes = opts.bytes ?? new TextEncoder().encode(text)
  return {
    ok: opts.ok ?? true,
    status: opts.status ?? 200,
    statusText: opts.statusText ?? "OK",
    headers: {
      get: (name) => (String(name).toLowerCase() === "content-type" ? contentType : null),
    },
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(bytes)
        controller.close()
      },
    }),
  }
}

function mockFetch(route) {
  globalThis.fetch = async (url) => {
    const href = String(url)
    return route(href)
  }
}

/** Minimal stand-in for the OpenCode v2 plugin context, capturing registered tools. */
function mockV2Context(options = {}) {
  const registered = new Map()
  const editor = {
    list: () => [...registered.values()],
    get: (id) => registered.get(id),
    namespace: () => {},
    add: (t) => registered.set(t.name, t),
    update: (id, update) => {
      const t = registered.get(id)
      if (t) update(t)
    },
    remove: (id) => registered.delete(id),
  }
  return {
    registered,
    ctx: {
      options,
      tool: {
        transform: async (cb) => {
          cb(editor)
          return { dispose: async () => {} }
        },
        reload: async () => {},
        list: async () => [...registered.values()],
        hook: async () => ({ dispose: async () => {} }),
      },
    },
  }
}

function v2ToolContext() {
  return { signal: new AbortController().signal }
}

test("pickPositiveInt falls back on invalid input", () => {
  assert.equal(pickPositiveInt("5", 3), 5)
  assert.equal(pickPositiveInt(7, 3), 7)
  assert.equal(pickPositiveInt("abc", 3), 3)
  assert.equal(pickPositiveInt("-1", 3), 3)
  assert.equal(pickPositiveInt("5.5", 3), 3)
  assert.equal(pickPositiveInt(0, 3), 3)
  assert.equal(pickPositiveInt(null, 3), 3)
  assert.equal(pickPositiveInt(undefined, 3), 3)
})

test("normalizeOptions fills defaults and honours overrides", () => {
  const defaults = normalizeOptions({})
  assert.equal(defaults.maxResults, DEFAULT_MAX_RESULTS)
  assert.equal(defaults.maxContent, 8000)
  assert.equal(defaults.fetchPages, true)
  assert.equal(typeof defaults.userAgent, "string")

  const custom = normalizeOptions({ maxResults: "3", maxContent: 100, fetchPages: false })
  assert.equal(custom.maxResults, 3)
  assert.equal(custom.maxContent, 100)
  assert.equal(custom.fetchPages, false)
})

test("isPrivateAddress detects private and loopback ranges", () => {
  assert.equal(isPrivateAddress("127.0.0.1"), true)
  assert.equal(isPrivateAddress("10.0.0.1"), true)
  assert.equal(isPrivateAddress("172.16.0.1"), true)
  assert.equal(isPrivateAddress("172.31.255.255"), true)
  assert.equal(isPrivateAddress("192.168.1.1"), true)
  assert.equal(isPrivateAddress("169.254.1.1"), true)
  assert.equal(isPrivateAddress("100.64.0.1"), true)
  assert.equal(isPrivateAddress("224.0.0.1"), true)
  assert.equal(isPrivateAddress("0.0.0.0"), true)
  assert.equal(isPrivateAddress("::1"), true)
  assert.equal(isPrivateAddress("fe80::1"), true)
  assert.equal(isPrivateAddress("fd00::1"), true)

  assert.equal(isPrivateAddress("8.8.8.8"), false)
  assert.equal(isPrivateAddress("93.184.216.34"), false)
  assert.equal(isPrivateAddress("2606:4700::1"), false)
})

test("isPrivateAddress catches bracketed IPv6 literals (SSRF bypass regression)", () => {
  // URLs keep the brackets in `hostname`; these all used to slip through.
  assert.equal(isPrivateAddress("[::1]"), true)
  assert.equal(isPrivateAddress("[::]"), true)
  assert.equal(isPrivateAddress("[fe80::1]"), true)
  assert.equal(isPrivateAddress("[fd12::1]"), true)
  // IPv4-mapped IPv6 in both dotted and hextet form (URL normalizes the latter).
  assert.equal(isPrivateAddress("[::ffff:127.0.0.1]"), true)
  assert.equal(isPrivateAddress("[::ffff:7f00:1]"), true)
  assert.equal(isPrivateAddress("::ffff:10.0.0.1"), true)
  assert.equal(isPrivateAddress("::ffff:a9fe:a9fe"), true) // 169.254.169.254
  // Zone ids must not hide the real address either.
  assert.equal(isPrivateAddress("[fe80::1%25eth0]"), true)
  // Public IPv6 literals still pass.
  assert.equal(isPrivateAddress("[2606:4700::1]"), false)
  assert.equal(isPrivateAddress("[2001:4860:4860::8888]"), false)
})

test("decodeDuckDuckGoUrl unwraps redirects and leaves plain URLs", () => {
  assert.equal(
    decodeDuckDuckGoUrl("//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa&rut=1"),
    "https://example.com/a",
  )
  assert.equal(decodeDuckDuckGoUrl("https://example.com/b"), "https://example.com/b")
  assert.equal(decodeDuckDuckGoUrl(""), "")
})

test("parseResults extracts, decodes, and de-duplicates hits", () => {
  const hits = parseResults(SAMPLE_RESULTS)
  assert.equal(hits.length, 2)
  assert.equal(hits[0].url, "https://example.com/page")
  assert.equal(hits[0].title, "Example")
  assert.equal(hits[0].snippet, "Some snippet text.")
  assert.equal(hits[1].url, "https://other.org/x")
})

test("simplifyHtml returns main content as markdown, not a summary", () => {
  const html = `<!DOCTYPE html><html><head><title>T</title><style>.x{color:red}</style></head>
    <body>
      <nav><a href="#">Home</a></nav>
      <main>
        <h1>Hello</h1>
        <p>This is <strong>important</strong> content.</p>
        <script>alert('xss')</script>
      </main>
      <footer>© 2026</footer>
    </body></html>`
  const md = simplifyHtml(html, 1000)
  assert.match(md, /Hello/)
  assert.match(md, /This is \*\*important\*\* content\./)
  assert.doesNotMatch(md, /alert/)
  assert.doesNotMatch(md, /xss/)
  assert.doesNotMatch(md, /Home/)
  assert.doesNotMatch(md, /© 2026/)
})

test("simplifyHtml truncates at maxChars", () => {
  const html = `<body><main><p>${"a".repeat(500)}</p></main></body>`
  const md = simplifyHtml(html, 100)
  assert.ok(md.length <= 100 + 40)
  assert.match(md, /truncated/)
})

test("simplifyHtml handles empty input", () => {
  assert.equal(simplifyHtml("", 100), "")
  assert.equal(simplifyHtml("   ", 100), "")
})

test("search hits DuckDuckGo and builds results", async () => {
  mockFetch((href) => {
    assert.ok(href.startsWith(DUCKDUCKGO_URL))
    return htmlResponse(SAMPLE_RESULTS)
  })
  const results = await search("hello world", { maxResults: 3, fetchPages: false })
  assert.equal(results.length, 2)
  assert.equal(results[0].url, "https://example.com/page")
  assert.equal(results[0].content, "Some snippet text.")
  assert.equal(results[0].title, "Example")
})

test("search fetches and simplifies pages when fetchPages is on", async () => {
  mockFetch((href) => {
    if (href.startsWith(DUCKDUCKGO_URL)) return htmlResponse(SAMPLE_RESULTS)
    return htmlResponse(`<html><body><main><h1>Page</h1><p>Full content here.</p></main></body></html>`)
  })
  const results = await search("hello", { maxResults: 2, maxContent: 500 })
  assert.equal(results.length, 2)
  assert.match(results[0].content, /Full content here\./)
  assert.match(results[1].content, /Page/)
})

test("search falls back to snippet when page fetch fails", async () => {
  mockFetch((href) => {
    if (href.startsWith(DUCKDUCKGO_URL)) return htmlResponse(SAMPLE_RESULTS)
    return { ok: false, status: 404, statusText: "Not Found", headers: { get: () => "text/html" }, body: new ReadableStream({ start(c) { c.close() } }) }
  })
  const results = await search("hello", { maxResults: 2, maxContent: 500 })
  assert.equal(results[0].content, "Some snippet text.")
})

test("search rejects an empty query", async () => {
  await assert.rejects(() => search("   ", {}), /non-empty/)
})

test("search returns a placeholder when there are no results", async () => {
  mockFetch(() => htmlResponse("<html><body>nothing</body></html>"))
  const results = await search("zzzz", { maxResults: 5 })
  assert.equal(results.length, 1)
  assert.equal(results[0].title, "Web search")
})

test("fetchAndSimplify returns snippet on failure", async () => {
  mockFetch(() => ({ ok: false, status: 500, statusText: "Error", headers: { get: () => "text/html" }, body: new ReadableStream({ start(c) { c.close() } }) }))
  const content = await fetchAndSimplify({ url: "https://example.com", title: "T", snippet: "snippet" }, normalizeOptions({}))
  assert.equal(content, "snippet")
})

test("fetchAndSimplify refuses private addresses", async () => {
  const content = await fetchAndSimplify({ url: "http://127.0.0.1/admin", title: "T", snippet: "snippet" }, normalizeOptions({}))
  assert.equal(content, "snippet")
})

test("toContent renders markdown for each result", () => {
  const content = toContent([{ url: "https://a", title: "A", content: "body", time: {} }])
  assert.match(content, /## A/)
  assert.match(content, /https:\/\/a/)
  assert.match(content, /body/)
  assert.equal(toContent([]), "No search results.")
})

test("plugin exports a server module registering a websearch tool", async () => {
  assert.equal(typeof plugin.id, "string")
  assert.equal(plugin.id, "websearch")
  assert.equal(typeof plugin.server, "function")
  const hooks = await plugin.server({}, {})
  assert.ok(hooks.tool)
  assert.ok(hooks.tool["web-search"])
  assert.equal(hooks.tool["web-search"].description.length > 0, true)
  assert.equal(hooks.tool["web-search"].args.query instanceof Object, true)
})

test("plugin server tool execute runs a search via the tool", async () => {
  mockFetch((href) => {
    if (href.startsWith(DUCKDUCKGO_URL)) return htmlResponse(SAMPLE_RESULTS)
    return htmlResponse(`<html><body><main><h1>Page</h1><p>Full content here.</p></main></body></html>`)
  })
  const hooks = await plugin.server({}, { maxResults: 2, maxContent: 500 })
  const result = await hooks.tool["web-search"].execute({ query: "hello" }, { abort: new AbortController().signal })
  assert.equal(typeof result, "string")
  assert.match(result, /## Example/)
  assert.match(result, /Full content here\./)
})

test("plugin registers a web-simplify tool", async () => {
  const hooks = await plugin.server({}, {})
  assert.ok(hooks.tool["web-simplify"])
  assert.equal(typeof hooks.tool["web-simplify"].execute, "function")
  assert.ok(hooks.tool["web-simplify"].args.url instanceof Object)
  assert.match(hooks.tool["web-simplify"].description, /NOT a summary/)
})

test("web-simplify fetches a URL and returns simplified markdown", async () => {
  mockFetch((href) => htmlResponse(`<html><body><main><h1>My Page</h1><p>Real content here.</p></main><nav>links</nav></body></html>`))
  const hooks = await plugin.server({}, { maxContent: 1000 })
  const result = await hooks.tool["web-simplify"].execute(
    { url: "https://example.com/article" },
    { abort: new AbortController().signal },
  )
  assert.match(result, /Real content here\./)
  assert.doesNotMatch(result, /links/)
})

test("web-simplify throws on private addresses", async () => {
  mockFetch(() => htmlResponse("<html><body>should not be reached</body></html>"))
  const hooks = await plugin.server({}, {})
  await assert.rejects(
    () => hooks.tool["web-simplify"].execute({ url: "http://127.0.0.1/admin" }, { abort: new AbortController().signal }),
    /private|loopback|SSRF|public/i,
  )
})

test("web-simplify throws when no readable content", async () => {
  mockFetch(() => htmlResponse("<html><head><title>x</title></head><body></body></html>"))
  const hooks = await plugin.server({}, {})
  await assert.rejects(
    () => hooks.tool["web-simplify"].execute({ url: "https://example.com/empty" }, { abort: new AbortController().signal }),
    /readable content|extract/i,
  )
})

/* ------------------------------------------------------------------ *
 * OpenCode v2 plugin API (setup entry point)
 * ------------------------------------------------------------------ */

test("plugin default export supports both v1 and v2 entry points", () => {
  assert.equal(plugin.id, "websearch")
  assert.equal(typeof plugin.server, "function")
  assert.equal(typeof plugin.setup, "function")
})

test("v2 setup registers web-search and web-simplify tools", async () => {
  const { ctx, registered } = mockV2Context()
  await plugin.setup(ctx)
  assert.deepEqual([...registered.keys()].sort(), ["web-search", "web-simplify"])

  const search = registered.get("web-search")
  assert.ok(search.description.length > 0)
  assert.equal(search.input.type, "object")
  assert.equal(search.input.properties.query.type, "string")
  assert.deepEqual(search.input.required, ["query"])

  const simplify = registered.get("web-simplify")
  assert.match(simplify.description, /NOT a summary/)
  assert.equal(simplify.input.properties.url.type, "string")
  assert.deepEqual(simplify.input.required, ["url"])
})

test("v2 web-search execute returns simplified content", async () => {
  mockFetch((href) => {
    if (href.startsWith(DUCKDUCKGO_URL)) return htmlResponse(SAMPLE_RESULTS)
    return htmlResponse(`<html><body><main><h1>Page</h1><p>Full content here.</p></main></body></html>`)
  })
  const { ctx, registered } = mockV2Context({ maxResults: 2, maxContent: 500 })
  await plugin.setup(ctx)
  const result = await registered.get("web-search").execute({ query: "hello" }, v2ToolContext())
  assert.equal(typeof result.content, "string")
  assert.match(result.content, /## Example/)
  assert.match(result.content, /Full content here\./)
})

test("v2 web-search honours ctx.options", async () => {
  mockFetch((href) => {
    if (href.startsWith(DUCKDUCKGO_URL)) return htmlResponse(SAMPLE_RESULTS)
    return htmlResponse(`<html><body><main><p>x</p></main></body></html>`)
  })
  const { ctx, registered } = mockV2Context({ maxResults: 1, fetchPages: false })
  await plugin.setup(ctx)
  const result = await registered.get("web-search").execute({ query: "hello" }, v2ToolContext())
  assert.match(result.content, /## Example/)
  assert.doesNotMatch(result.content, /## Other/)
})

test("v2 web-simplify execute returns simplified markdown", async () => {
  mockFetch(() => htmlResponse(`<html><body><main><h1>My Page</h1><p>Real content here.</p></main><nav>links</nav></body></html>`))
  const { ctx, registered } = mockV2Context({ maxContent: 1000 })
  await plugin.setup(ctx)
  const result = await registered.get("web-simplify").execute({ url: "https://example.com/article" }, v2ToolContext())
  assert.match(result.content, /Real content here\./)
  assert.doesNotMatch(result.content, /links/)
})

test("v2 web-simplify throws on private addresses", async () => {
  mockFetch(() => htmlResponse("<html><body>should not be reached</body></html>"))
  const { ctx, registered } = mockV2Context()
  await plugin.setup(ctx)
  await assert.rejects(
    () => registered.get("web-simplify").execute({ url: "http://127.0.0.1/admin" }, v2ToolContext()),
    /private|loopback|SSRF|public/i,
  )
})

/* ------------------------------------------------------------------ *
 * Robustness regressions: content types, crashes, error context
 * ------------------------------------------------------------------ */

async function simplifyTool(options = {}) {
  const hooks = await plugin.server({}, options)
  return (url, signal = new AbortController().signal) =>
    hooks.tool["web-simplify"].execute({ url }, { abort: signal })
}

test("web-simplify returns JSON content pretty-printed instead of failing", async () => {
  mockFetch(() => typedResponse('{"b":2,"a":[1,2]}', "application/json"))
  const simplify = await simplifyTool({ maxContent: 2000 })
  const result = await simplify("https://example.com/data.json")
  assert.match(result, /"b": 2/)
  assert.match(result, /"a": \[/)
  assert.match(result, /```/) // preserved verbatim inside a fenced block
})

test("web-simplify returns plain text content verbatim", async () => {
  mockFetch(() => typedResponse("first line\nsecond & <third> line", "text/plain"))
  const simplify = await simplifyTool({ maxContent: 2000 })
  const result = await simplify("https://example.com/notes.txt")
  assert.match(result, /first line/)
  assert.match(result, /second & <third> line/)
})

test("web-simplify keeps XML/RSS as text instead of rejecting it", async () => {
  mockFetch(() => typedResponse("<rss><channel><title>Feed Title Here</title></channel></rss>", "application/rss+xml"))
  const simplify = await simplifyTool({ maxContent: 2000 })
  const result = await simplify("https://example.com/feed.xml")
  assert.match(result, /Feed Title Here/)
})

test("web-simplify rejects binary content types with a clear error", async () => {
  mockFetch(() => typedResponse("%PDF-1.7 ...", "application/pdf"))
  const simplify = await simplifyTool()
  await assert.rejects(() => simplify("https://example.com/doc.pdf"), /unsupported content type/i)
})

test("web-simplify rejects binary bodies even without a content type", async () => {
  const bytes = new Uint8Array([0x41, 0x00, 0x42, 0x00, 0x00, 0x00, 0x43, 0x00])
  mockFetch(() => typedResponse("", null, { bytes }))
  const simplify = await simplifyTool()
  await assert.rejects(() => simplify("https://example.com/mystery"), /binary/i)
})

test("fetchHtml still simplifies HTML when no content type was sent", async () => {
  mockFetch(() => typedResponse("<!DOCTYPE html><html><body><main><p>markup survives</p></main></body></html>", null))
  const simplify = await simplifyTool()
  const result = await simplify("https://example.com/untagged")
  assert.match(result, /markup survives/)
})

test("web-simplify decodes non-UTF-8 charsets from the content type", async () => {
  // "café naïve" encoded as ISO-8859-1 bytes.
  const bytes = new Uint8Array([0x63, 0x61, 0x66, 0xe9, 0x20, 0x6e, 0x61, 0xef, 0x76, 0x65])
  mockFetch(() => typedResponse("", "text/html; charset=iso-8859-1", { bytes }))
  const simplify = await simplifyTool()
  const result = await simplify("https://example.com/latin1")
  assert.match(result, /café naïve/)
})

test("simplifyHtml never crashes on pathologically deep markup", () => {
  const deep = "<div>".repeat(20000) + "deep content" + "</div>".repeat(20000)
  const md = simplifyHtml(deep, 500)
  assert.equal(typeof md, "string")
  assert.match(md, /deep content/)
})

test("web-simplify reports invalid URLs with the offending input", async () => {
  const simplify = await simplifyTool()
  await assert.rejects(() => simplify("not a url at all"), /invalid url/i)
})

test("web-simplify wraps network errors with the failing URL", async () => {
  mockFetch(() => {
    throw new TypeError("fetch failed")
  })
  const simplify = await simplifyTool()
  await assert.rejects(
    () => simplify("https://example.com/boom"),
    /Fetch failed for https:\/\/example\.com\/boom: fetch failed/,
  )
})

test("web-simplify refuses bracketed IPv6 loopback before any fetch (SSRF regression)", async () => {
  mockFetch(() => {
    throw new Error("fetch must not be called")
  })
  const simplify = await simplifyTool()
  await assert.rejects(() => simplify("http://[::1]:1/"), /private address/i)
  await assert.rejects(() => simplify("http://[::ffff:127.0.0.1]:1/"), /private address/i)
})

test("fetchHtml honours an already-aborted signal without fetching", async () => {
  const { fetchHtml } = await import("../dist/index.js")
  const ac = new AbortController()
  ac.abort(new Error("already aborted"))
  mockFetch(() => {
    throw new Error("fetch must not be called")
  })
  await assert.rejects(
    () => fetchHtml("https://example.com/never", { signal: ac.signal }),
    /already aborted/i,
  )
})

test("normalizeOptions treats string falsies for fetchPages as false", () => {
  assert.equal(normalizeOptions({ fetchPages: "false" }).fetchPages, false)
  assert.equal(normalizeOptions({ fetchPages: "0" }).fetchPages, false)
  assert.equal(normalizeOptions({ fetchPages: "no" }).fetchPages, false)
  assert.equal(normalizeOptions({ fetchPages: true }).fetchPages, true)
  assert.equal(normalizeOptions({}).fetchPages, true)
})

test("search falls back to snippets when a result page is binary", async () => {
  mockFetch((href) => {
    if (href.startsWith(DUCKDUCKGO_URL)) return htmlResponse(SAMPLE_RESULTS)
    return typedResponse("%PDF-1.4 ...", "application/pdf")
  })
  const results = await search("hello", { maxResults: 2, maxContent: 500 })
  assert.equal(results[0].content, "Some snippet text.")
  assert.equal(results[1].content, "Another snippet.")
})
