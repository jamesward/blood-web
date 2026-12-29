#!/bin/sh
# Writes pkg/web_js/runtime.blood: the minified runtime as Blood strings, so that a server that
# depends on `web_js` serves it from its own binary, locked like any package. Run it after
# rebuilding js/*.min.js; `web_js_tests.blood` fails when they differ.
set -eu
cd "$(dirname "$0")/.."
out=pkg/web_js/runtime.blood
{
    echo "/// The browser runtime, minified (\`js/*.min.js\`), written by \`scripts/embed-js.sh\`. Don't edit."
    echo "namespace web_js"
    echo
    for f in dom gpu canvas2d audio; do
        if grep -q '"##' "js/blood-$f.min.js"; then echo "js/blood-$f.min.js holds \"##" >&2; exit 1; fi
        name=$(echo "$f" | tr a-z A-Z)
        echo "/// \`js/blood-$f.min.js\`."
        printf 'pub const web_js.%s: str = r##"' "$name"
        cat "js/blood-$f.min.js"
        echo '"##'
        echo
    done
} > "$out"
echo "wrote $out"
