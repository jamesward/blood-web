#!/bin/sh
# Writes pkg/web/js/runtime.blood: the opt-in capability runtimes, minified, as Blood strings, so
# that a server that depends on `web.js` serves them from its own binary, locked like any package.
# `web.runtime` embeds the boot bundles; these are the ones it leaves out. Run it after
# `bun scripts/build-js.mjs --all`; `pkg/web/js/js_tests.blood` fails when they differ.
set -eu
cd "$(dirname "$0")/.."
out=pkg/web/js/runtime.blood
{
    echo "/// The opt-in capability runtimes, minified (\`js/*.min.js\`), written by \`scripts/embed-js.sh\`. Don't edit."
    echo "namespace web.js"
    for f in canvas2d gpu audio worklet; do
        src="js/blood-$f.min.js"
        if grep -q '"##' "$src"; then echo "$src holds \"##" >&2; exit 1; fi
        name=$(echo "$f" | tr a-z- A-Z_)
        echo
        echo "/// \`$src\`."
        printf 'pub const web.js.%s: str = r##"' "$name"
        cat "$src"
        echo '"##'
    done
} > "$out"
echo "wrote $out"
