#!/bin/sh
# Writes pkg/web/js/runtime.blood: the minified browser runtime as Blood strings, so that a server
# that depends on `web.js` serves it from its own binary, locked like any package. Run it after
# `bun scripts/build-js.mjs --all`; `pkg/web/js/js_tests.blood` fails when they differ.
set -eu
cd "$(dirname "$0")/.."
out=pkg/web/js/runtime.blood
{
    echo "/// The browser runtime, minified (\`js/*.min.js\`), written by \`scripts/embed-js.sh\`. Don't edit."
    echo "namespace web.js"
    for f in tap boot boot-prod boot-slots-pure motion net media canvas2d gpu audio worklet; do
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
