//  =====================================================================
//  The module doc, kept twice
//  =====================================================================
//  index.js names index.d.ts as its types, so `deno doc` and JSR read the
//  module doc from index.d.ts and never from index.js. Both files carry
//  it: the copy in index.js is the one a person editing the code sees.
//  A fix to one copy alone passes every other check, and either
//  reaches no reader or leaves the code saying something else. So the
//  two are compared here, letter for letter. Change both together.

import { assert, assertEquals } from "@std/assert";

const SOURCE_FILE = "index.js";
const TYPES_FILE = "index.d.ts";

//  The tag that marks a doc comment as the module's own, and the two
//  ends of a doc comment.
const MODULE_TAG = "@module";
const DOC_START = "/**";
const DOC_END = "*/";

//  The doc comment that holds the @module tag, from its opening to
//  its close, or null when the text has none.
function findModuleDoc(text) {
    const tag = text.indexOf(MODULE_TAG);

    if (tag === -1) {
        return null;
    }

    const start = text.lastIndexOf(DOC_START, tag);
    const end = text.indexOf(DOC_END, tag);

    if (start === -1) {
        return null;
    }

    if (end === -1) {
        return null;
    }

    return text.slice(start, end + DOC_END.length);
}

//  A file in this folder, as text.
function readBeside(name) {
    return Deno.readTextFile(new URL(name, import.meta.url));
}

Deno.test("module doc — index.js and index.d.ts hold the same", async () => {
    const source = findModuleDoc(await readBeside(SOURCE_FILE));
    const types = findModuleDoc(await readBeside(TYPES_FILE));

    assert(source !== null, `${SOURCE_FILE} has no ${MODULE_TAG} comment`);
    assert(types !== null, `${TYPES_FILE} has no ${MODULE_TAG} comment`);

    assertEquals(source, types);
});
