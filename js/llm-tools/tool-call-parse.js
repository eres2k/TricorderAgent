/* Textual tool-call parser — THE shared implementation.
   Some OpenAI-compatible backends don't lift a model's *textual* tool-call
   syntax into the structured `tool_calls` field — the model emits the call
   inline in `content` instead, e.g.
     <tool_call>{"name":"web_search","arguments":{"query":"…"}}</tool_call>
   or the function/parameter form
     <tool_call><function=run_command><parameter=command>…</parameter></function></tool_call>
   Left untouched, that markup leaks to the user and the tool never runs.

   This used to exist twice — js/llm.js for the interactive chat and server.js
   for the background loops — and the copies drifted: the server recovered
   truncated calls (unclosed wrappers, bare <function=…>) and coerced argument
   types while the client did neither, so the same model output executed in a
   scheduled task and leaked as raw markup in the chat. One module, loaded by
   both sides (browser via <script>, server via require), same convention as
   registry.js / tool-index.js. The union of both dialects lives here:
     - closed AND unclosed <tool_call> wrappers (truncation drops closers)
     - bare <function=…> blocks, closed and unclosed
     - JSON bodies: single object or array, optionally ```json-fenced,
       with every name/argument alias either side ever accepted
     - <parameter=…> value coercion (int/float/bool/JSON), because a
       schema-strict tool must see {"limit":5}, not {"limit":"5"} */

const TricorderToolCallParse = (() => {
    'use strict';

    // Parse textual tool calls out of `content`. Returns { toolCalls, text }
    // where text has every RECOGNISED call removed — unparseable blocks are
    // left in place rather than silently swallowed.
    function parseTextToolCalls(content) {
        const text = String(content || '');
        if (!/<tool_call|<function\s*=/i.test(text)) return { toolCalls: [], text };
        const calls = [];

        const pushCall = (name, args) => {
            if (!name) return false;
            calls.push({
                id: `txt_${Date.now().toString(36)}_${calls.length}`,
                type: 'function',
                function: {
                    name: String(name).trim(),
                    arguments: typeof args === 'string' ? args : JSON.stringify(args || {}),
                },
            });
            return true;
        };

        const coerce = (v) => {
            if (/^-?\d+$/.test(v)) return parseInt(v, 10);
            if (/^-?\d*\.\d+$/.test(v)) return parseFloat(v);
            if (v === 'true' || v === 'false') return v === 'true';
            if (/^[[{]/.test(v)) { try { return JSON.parse(v); } catch { /* keep raw string */ } }
            return v;
        };

        // One JSON item → one call, tolerating every alias either side accepted.
        const pushJsonItem = (item) => {
            if (!item || typeof item !== 'object') return false;
            const name = item.name || item.function?.name || item.function || item.tool || item.tool_name;
            if (!name || typeof name !== 'string') return false;
            let a = item.arguments ?? item.parameters ?? item.args ?? {};
            if (typeof a === 'string') { try { a = JSON.parse(a); } catch { /* keep string */ } }
            return pushCall(name, a);
        };

        // Turn one inner blob into call(s). The explicit <function=…> tag form
        // goes first — its <parameter> values can legitimately contain { }
        // that aren't JSON (a Python f-string), which the JSON fallback would
        // misparse. Then JSON: fence-stripped, single object or array.
        const parseInner = (blob) => {
            const s = String(blob);
            const fn = s.match(/<function\s*=\s*([^>\s]+)\s*>/i);
            if (fn) {
                const args = {};
                const re = /<parameter\s*=\s*([^>\s]+)\s*>([\s\S]*?)<\/parameter\s*>/gi;
                let pm;
                while ((pm = re.exec(s)) !== null) args[pm[1].trim()] = coerce(pm[2].trim());
                return pushCall(fn[1], args);
            }
            const jsonCandidate = s
                .replace(/^```(?:json)?\s*/i, '')
                .replace(/\s*```$/i, '')
                .trim();
            if (jsonCandidate.startsWith('{') || jsonCandidate.startsWith('[')) {
                try {
                    const parsed = JSON.parse(jsonCandidate);
                    const items = Array.isArray(parsed) ? parsed : [parsed];
                    let pushed = 0;
                    for (const item of items) if (pushJsonItem(item)) pushed++;
                    if (pushed > 0) return true;
                } catch { /* fall through */ }
            }
            // Last resort: first {...} anywhere in the blob (prose around it).
            const j = s.match(/\{[\s\S]*\}/);
            if (j) {
                try { return pushJsonItem(JSON.parse(j[0])); }
                catch { /* not JSON — give up on this block */ }
            }
            return false;
        };

        let cleaned = text;
        // <tool_call> … </tool_call> (closed first, then a tolerant unclosed
        // variant for truncated output that dropped the closing tag).
        cleaned = cleaned.replace(/<tool_call>\s*([\s\S]*?)\s*<\/tool_call\s*>/gi, (m, inner) => parseInner(inner) ? '' : m);
        cleaned = cleaned.replace(/<tool_call>\s*([\s\S]*?)\s*$/i, (m, inner) => parseInner(inner) ? '' : m);
        // Bare <function=…>…</function> with no wrapper (closed + unclosed).
        cleaned = cleaned.replace(/<function\s*=\s*[^>]+>[\s\S]*?<\/function\s*>/gi, (m) => parseInner(m) ? '' : m);
        cleaned = cleaned.replace(/<function\s*=\s*[^>]+>[\s\S]*$/i, (m) => parseInner(m) ? '' : m);

        return { toolCalls: calls, text: cleaned };
    }

    return { parseTextToolCalls };
})();

if (typeof module !== 'undefined' && module.exports) {
    module.exports = TricorderToolCallParse;
}
if (typeof window !== 'undefined') {
    window.TricorderToolCallParse = TricorderToolCallParse;
}
