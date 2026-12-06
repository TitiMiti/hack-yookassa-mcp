#!/usr/bin/env python3
"""Generate the layout override from the installed, pinned Chatwoot image.

Run in chatwoot-config before applying compose. No credentials are read.
"""
import pathlib
import subprocess

container = 'esse-support-chatwoot-rails-1'
layout = subprocess.check_output(
    ['docker', 'exec', container, 'cat', '/app/app/views/layouts/vueapp.html.erb'],
    text=True,
)
stylesheet = '<link rel="stylesheet" href="/brand/chatwoot.css">'
if layout.count('</head>') != 1:
    raise SystemExit('Unexpected Chatwoot layout: expected exactly one </head>')
if stylesheet not in layout:
    layout = layout.replace('</head>', f'  {stylesheet}\n  </head>')
pathlib.Path('chatwoot-vueapp.html.erb').write_text(layout)
print('Prepared chatwoot-vueapp.html.erb')