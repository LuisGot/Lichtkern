#!/usr/bin/env bash
set -euo pipefail

[[ $# == 1 && -f $1 ]] || { echo "Expected one package tarball" >&2; exit 1; }
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cp -R test "$1" "$work/"
cd "$work"
echo '{"type":"module","private":true}' >package.json
npm install --ignore-scripts ./*.tgz

cli=node_modules/.bin/lichtkern
"$cli" example tide -o scene.ts
"$cli" web scene.ts --optimize size -o tide.html
"$cli" inspect scene.ts --find Pool --json --fields path,source

cp -R node_modules/lichtkern/{dist,examples} .
node --test test/{core,dynamics,example,motion}.test.ts
