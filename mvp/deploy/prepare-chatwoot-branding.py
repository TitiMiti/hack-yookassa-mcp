#!/usr/bin/env python3
"""Generate the layout override from the installed, pinned Chatwoot image.

Run in chatwoot-config before applying compose. No credentials are read.
"""
import pathlib
import subprocess

image = 'chatwoot/chatwoot:v4.20.3@sha256:7c26463b42d999ece5449ebc6a8e66375a0eb1b007bd980a4ec468e9245388a0'
layout = subprocess.check_output(
    ['docker', 'run', '--rm', '--network', 'none', '--entrypoint', 'cat',
     image, '/app/app/views/layouts/vueapp.html.erb'],
    text=True,
)
stylesheet = '<link rel="stylesheet" href="/brand/chatwoot.css">'
if layout.count('</head>') != 1:
    raise SystemExit('Unexpected Chatwoot layout: expected exactly one </head>')
if stylesheet not in layout:
    layout = layout.replace('</head>', f'  {stylesheet}\n  </head>')
pathlib.Path('chatwoot-vueapp.html.erb').write_text(layout)
print('Prepared chatwoot-vueapp.html.erb')