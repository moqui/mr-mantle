/* CC0 1.0 Universal plus Grant of Patent License. See LICENSE.md. */
/* A GitHub Actions workflow file as the engine's ci.xml (docs/interfaces/Pipelines.md of the framework), for the subset
   below, so one workflow file runs on GitHub and here. Strict as ci.xml is: a key, an action or an expression outside the
   subset is an error that names its line. translate(text, options) answers {xml, pipelineName}; it throws "line N: ...".

   Subset:
   - name; on: push, pull_request (= merge-request), workflow_dispatch (= manual), each with branches; env.
   - jobs.<id>: runs-on (= the pool), needs, timeout-minutes, env, container (= the image; options.defaultImage when
     the job has none), steps. A job gets <report junit="test-results/*.xml"/>: JUnit files there are its report.
   - steps: name, run, env, working-directory, timeout-minutes, continue-on-error, if (success() only, and always() on
     upload-artifact, whose files the engine uploads also of a failed job); uses: actions/checkout (the engine's own
     checkout), actions/setup-java (only with a container: the image has the JDK), actions/cache (with path and key),
     actions/upload-artifact (with name, path, retention-days).
   - Expressions: ${{ env.NAME }}, ${{ github.sha }}, ${{ github.ref }}, and hashFiles('file') in a cache key. */
(function () {
    // ===== a YAML subset: block maps, block lists, plain and quoted scalars, | and > blocks, [a, b] lists =====
    function fail(line, message) { throw new Error("line " + line + ": " + message) }
    function lines(text) {
        const out = []
        String(text || "").replace(/\r\n?/g, "\n").split("\n").forEach((raw, i) => {
            if (/\t/.test(raw.match(/^\s*/)[0])) fail(i + 1, "a tab in the indentation")
            out.push({no: i + 1, raw, indent: raw.match(/^ */)[0].length, text: stripComment(raw).trim()})
        })
        return out
    }
    function stripComment(raw) {
        let quote = null
        for (let i = 0; i < raw.length; i++) {
            const c = raw[i]
            if (quote) { if (c === quote) quote = null; continue }
            if (c === "'" || c === '"') quote = c
            else if (c === "#" && (i === 0 || /\s/.test(raw[i - 1]))) return raw.slice(0, i)
        }
        return raw
    }
    function scalar(value, no) {
        const v = value.trim()
        if (v === "" || v === "~" || v === "null") return null
        if (/^[&*!]/.test(v)) fail(no, "anchors, aliases and tags are not supported")
        if (v.startsWith("{")) fail(no, "a flow map is not supported; use a block map")
        if (v.startsWith("[")) {
            if (!v.endsWith("]")) fail(no, "a list that does not end on its line")
            const inner = v.slice(1, -1).trim()
            return inner ? inner.split(",").map(item => scalar(item, no)) : []
        }
        if (v.startsWith('"')) {
            if (!v.endsWith('"') || v.length < 2) fail(no, "a quoted value that does not end on its line")
            return JSON.parse(v)
        }
        if (v.startsWith("'")) {
            if (!v.endsWith("'") || v.length < 2) fail(no, "a quoted value that does not end on its line")
            return v.slice(1, -1).replace(/''/g, "'")
        }
        if (v === "true") return true
        if (v === "false") return false
        if (/^-?\d+$/.test(v)) return Number(v)
        return v
    }
    function keyValue(text, no) {
        const m = text.match(/^("[^"]*"|'[^']*'|[^\s:'"][^:]*?)\s*:(?:\s+(.*)|$)/)
        if (!m) return null
        return {key: String(scalar(m[1], no)), value: m[2] === undefined ? "" : m[2]}
    }
    function parse(text) {
        const all = lines(text)
        const rows = all.filter(l => l.text !== "" && l.text !== "---")
        let at = 0
        function block(indent) {
            const first = rows[at]
            if (!first || first.indent < indent) return null
            return first.text.startsWith("- ") || first.text === "-" ? list(first.indent) : map(first.indent)
        }
        function blockScalar(style, parentIndent, no) {
            const body = []
            let indent = null
            for (const l of all.slice(no)) {
                if (l.raw.trim() === "") { body.push(""); continue }
                if (l.indent <= parentIndent) break
                if (indent === null) indent = l.indent
                if (l.indent < indent) break
                body.push(l.raw.slice(indent))
            }
            while (body.length && body[body.length - 1] === "") body.pop()
            // skip the rows the block took
            const lastNo = no + body.length
            while (at < rows.length && rows[at].no <= lastNo) at++
            const strip = /-$/.test(style)
            const out = style[0] === ">" ? body.join("\n").replace(/([^\n])\n(?=[^\n ])/g, "$1 ") : body.join("\n")
            return strip ? out : out + "\n"
        }
        function value(raw, indent, no) {
            const v = raw.trim()
            if (/^[|>][+-]?$/.test(v)) return blockScalar(v, indent, no)
            // a list may sit at its key's own indentation (- under the key)
            if (v === "") return rows[at] && rows[at].indent === indent && /^-( |$)/.test(rows[at].text) ? list(indent) : block(indent + 1)
            return scalar(v, no)
        }
        function map(indent) {
            const out = {}
            while (at < rows.length && rows[at].indent === indent && !rows[at].text.startsWith("- ")) {
                const row = rows[at++]
                const kv = keyValue(row.text, row.no)
                if (!kv) fail(row.no, "expected key: value")
                if (Object.hasOwn(out, kv.key)) fail(row.no, "the key " + kv.key + " is there twice")
                out["__line_" + kv.key] = row.no
                out[kv.key] = value(kv.value, indent, row.no)
            }
            if (at < rows.length && rows[at].indent > indent) fail(rows[at].no, "unexpected indentation")
            return out
        }
        function list(indent) {
            const out = []
            while (at < rows.length && rows[at].indent === indent && (rows[at].text.startsWith("- ") || rows[at].text === "-")) {
                const row = rows[at]
                const rest = row.text === "-" ? "" : row.text.slice(2)
                const inner = indent + 2 + (rest.match(/^ */)[0].length)
                if (rest.trim() === "") { at++; out.push(block(indent + 1)); continue }
                if (keyValue(rest.trim(), row.no)) {
                    // a map item: its first key is on the dash's line
                    rows[at] = {...row, indent: inner, text: rest.trim()}
                    const item = map(inner)
                    item.__line = row.no
                    out.push(item)
                } else {
                    at++
                    out.push(value(rest, indent, row.no))
                }
            }
            if (at < rows.length && rows[at].indent > indent) fail(rows[at].no, "unexpected indentation")
            return out
        }
        const root = block(0)
        if (at < rows.length) fail(rows[at].no, "unexpected text")
        if (!root || Array.isArray(root)) fail(1, "a workflow is a map of keys")
        return root
    }

    // ===== the workflow as ci.xml =====
    const keys = o => Object.keys(o).filter(k => !k.startsWith("__line"))
    const lineAt = (o, k) => o["__line_" + k] || o.__line || 1
    function only(o, allowed, what) {
        for (const k of keys(o)) if (!allowed.includes(k)) fail(lineAt(o, k), what + " has " + k + ", which is not supported here")
    }
    const xmlText = s => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")
        .replace(/\n/g, "&#10;")
    const NAME = /^[A-Za-z0-9._-]+$/
    function expr(text, line, cacheKey) {
        return String(text).replace(/\$\{\{\s*(.*?)\s*\}\}/g, (all, inner) => {
            let m
            if ((m = inner.match(/^env\.([A-Za-z_][A-Za-z0-9_]*)$/))) return "${" + m[1] + "}"
            if (inner === "github.sha") return "${MOQUI_CI_COMMIT}"
            if (inner === "github.ref") return "${MOQUI_CI_REF}"
            if (cacheKey && (m = inner.match(/^hashFiles\(\s*'([^'*]+)'\s*\)$/))) return "${hash:" + m[1] + "}"
            fail(line, "the expression ${{ " + inner + " }} is not supported here")
        })
    }
    const list = (v, line, what) => v == null ? [] : Array.isArray(v) ? v.map(String)
        : typeof v === "string" ? [v] : fail(line, what + " is a name or a list of names")
    function events(on, line) {
        const map = {push: "push", pull_request: "merge-request", workflow_dispatch: "manual"}
        let names, branches = []
        if (typeof on === "string" || Array.isArray(on)) names = list(on, line, "on")
        else if (on && typeof on === "object") {
            names = keys(on)
            for (const name of names) {
                const spec = on[name]
                if (spec == null) continue
                if (typeof spec !== "object" || Array.isArray(spec)) fail(lineAt(on, name), "on." + name + " is a map")
                only(spec, name === "workflow_dispatch" ? [] : ["branches"], "on." + name)
                branches.push(...list(spec.branches, lineAt(spec, "branches"), "branches"))
            }
        } else fail(line, "on is missing")
        for (const n of names) if (!map[n]) fail(line, "the event " + n + " is not supported here")
        return {on: [...new Set(names.map(n => map[n]))].join(" "), branches: [...new Set(branches)].join(" ")}
    }
    function envXml(env, line, pad) {
        if (env == null) return []
        if (typeof env !== "object" || Array.isArray(env)) fail(line, "env is a map")
        return keys(env).map(k => {
            if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) fail(lineAt(env, k), "the variable name " + k + " is not valid")
            return pad + '<env name="' + k + '" value="' + xmlText(expr(env[k] ?? "", lineAt(env, k))) + '"/>'
        })
    }
    const quote = s => "'" + String(s).replace(/'/g, "'\\''") + "'"
    function step(s, job, out, line) {
        if (!s || typeof s !== "object" || Array.isArray(s)) fail(line, "a step is a map")
        const at = k => lineAt(s, k)
        if (s.uses != null) {
            only(s, ["uses", "name", "with", "if"], "a step that uses an action")
            const action = String(s.uses).replace(/@.*$/, "")
            const w = s.with || {}
            const ifText = s.if == null ? "success()" : String(s.if).replace(/^\$\{\{\s*|\s*\}\}$/g, "")
            if (ifText !== "success()" && !(action === "actions/upload-artifact" && ifText === "always()"))
                fail(at("if"), "if " + ifText + " is not supported here")
            if (action === "actions/checkout") { only(w, [], "actions/checkout"); return }
            if (action === "actions/setup-java") {
                only(w, ["java-version", "distribution"], "actions/setup-java")
                if (!job.container) fail(at("uses"), "actions/setup-java needs the job's container: the image has the JDK")
                return
            }
            if (action === "actions/cache") {
                only(w, ["path", "key"], "actions/cache")
                if (!w.path || !w.key) fail(at("uses"), "actions/cache needs path and key")
                out.caches.push('<cache key="' + xmlText(expr(w.key, lineAt(w, "key"), true)) + '" path="' + xmlText(w.path) + '"/>')
                return
            }
            if (action === "actions/upload-artifact") {
                only(w, ["name", "path", "retention-days"], "actions/upload-artifact")
                if (!w.path) fail(at("uses"), "actions/upload-artifact needs path")
                const name = String(w.name || "artifact")
                if (!NAME.test(name)) fail(lineAt(w, "name"), "the artifact name " + name + " is not valid")
                out.artifacts.push('<artifact name="' + name + '" path="' + xmlText(w.path) + '"'
                    + (w["retention-days"] ? ' retention-days="' + Number(w["retention-days"]) + '"' : "") + "/>")
                return
            }
            fail(at("uses"), "the action " + action + " is not supported here")
        }
        only(s, ["run", "name", "env", "working-directory", "timeout-minutes", "continue-on-error", "if"], "a step")
        if (s.run == null) fail(line, "a step has run or uses")
        if (s.if != null && String(s.if).replace(/^\$\{\{\s*|\s*\}\}$/g, "") !== "success()") fail(at("if"), "if " + s.if + " is not supported here")
        let run = expr(String(s.run).replace(/\n$/, ""), at("run"))
        if (s.env != null) {
            if (typeof s.env !== "object" || Array.isArray(s.env)) fail(at("env"), "env is a map")
            run = keys(s.env).map(k => {
                if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) fail(lineAt(s.env, k), "the variable name " + k + " is not valid")
                return "export " + k + "=" + quote(expr(s.env[k] ?? "", lineAt(s.env, k)))
            }).join("; ") + "\n" + run
        }
        if (s["working-directory"] != null) run = "cd " + quote(s["working-directory"]) + " || exit 1\n" + run
        out.steps.push("<step" + (s.name ? ' name="' + xmlText(s.name) + '"' : "") + ' run="' + xmlText(run) + '"'
            + (s["timeout-minutes"] ? ' timeout-minutes="' + Number(s["timeout-minutes"]) + '"' : "")
            + (s["continue-on-error"] === true ? ' continue-on-error="true"' : "") + "/>")
    }
    function translate(text, options = {}) {
        const w = parse(text)
        only(w, ["name", "on", "env", "jobs"], "the workflow")
        const pipelineName = String(options.pipelineName || w.name || "workflow").replace(/[^A-Za-z0-9._-]+/g, "-")
        const ev = events(w.on, lineAt(w, "on"))
        if (!w.jobs || typeof w.jobs !== "object" || Array.isArray(w.jobs) || !keys(w.jobs).length) fail(lineAt(w, "jobs"), "jobs is a map of jobs")
        const ids = keys(w.jobs)
        const jobs = ids.map(id => {
            const j = w.jobs[id], line = lineAt(w.jobs, id)
            if (!NAME.test(id)) fail(line, "the job name " + id + " is not valid")
            if (!j || typeof j !== "object" || Array.isArray(j)) fail(line, "a job is a map")
            if (j.services != null) fail(lineAt(j, "services"), "services are not supported here")
            only(j, ["name", "runs-on", "needs", "timeout-minutes", "env", "container", "steps"], "the job " + id)
            if (j.container && typeof j.container === "object") only(j.container, ["image"], "container")
            const image = j.container == null ? options.defaultImage : typeof j.container === "string" ? j.container : j.container.image
            if (!image) fail(line, "the job " + id + " names no container image")
            const pool = j["runs-on"] == null ? null : Array.isArray(j["runs-on"]) ? fail(lineAt(j, "runs-on"), "runs-on is one pool name") : String(j["runs-on"])
            const needs = list(j.needs, lineAt(j, "needs"), "needs")
            for (const n of needs) if (!ids.includes(n)) fail(lineAt(j, "needs"), "the job " + id + " needs " + n + ", which is not there")
            if (!Array.isArray(j.steps) || !j.steps.length) fail(line, "the job " + id + " has no steps")
            const out = {steps: [], caches: [], artifacts: []}
            j.steps.forEach((s, i) => step(s, j, out, s?.__line || line))
            if (!out.steps.length) fail(line, "the job " + id + " has no run step")
            return {id, needs, xml: ['        <job name="' + id + '" image="' + xmlText(image) + '"' + (pool ? ' pool="' + xmlText(pool) + '"' : "")
                + (j["timeout-minutes"] ? ' timeout-minutes="' + Number(j["timeout-minutes"]) + '"' : "")
                + (needs.length ? ' needs="' + needs.join(" ") + '"' : "") + ">",
                ...envXml(j.env, lineAt(j, "env"), "            "),
                ...out.caches.map(c => "            " + c), ...out.steps.map(s => "            " + s),
                ...out.artifacts.map(a => "            " + a), '            <report junit="test-results/*.xml"/>', "        </job>"]}
        })
        // a needs cycle
        const state = {}
        const visit = (id, trail) => {
            if (state[id] === 2) return
            if (state[id] === 1) fail(lineAt(w.jobs, id), "the jobs need each other: " + [...trail, id].join(" > "))
            state[id] = 1
            for (const n of jobs.find(j => j.id === id).needs) visit(n, [...trail, id])
            state[id] = 2
        }
        ids.forEach(id => visit(id, []))
        const pipelineEnv = {...(w.env && typeof w.env === "object" ? w.env : {}), ...(options.env || {})}
        const xml = ["<ci>", '    <pipeline name="' + pipelineName + '" on="' + ev.on + '"' + (ev.branches ? ' branches="' + xmlText(ev.branches) + '"' : "") + ">",
            ...envXml(pipelineEnv, lineAt(w, "env"), "        "), ...jobs.flatMap(j => j.xml), "    </pipeline>", "</ci>", ""].join("\n")
        return {xml, pipelineName, manual: ev.on.split(" ").includes("manual")}
    }
    return {translate, parse}
})()
