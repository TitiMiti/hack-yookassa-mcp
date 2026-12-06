#!/usr/bin/env python3
"""Generate the layout override from the installed, pinned Chatwoot image.

Run in chatwoot-config before applying compose. No credentials are read.
"""
import pathlib
import subprocess

image = 'chatwoot/chatwoot:v4.20.3@sha256:7c26463b42d999ece5449ebc6a8e66375a0eb1b007bd980a4ec468e9245388a0'
stylesheet = '<link rel="stylesheet" href="/brand/chatwoot.css">'
templates = {
    'chatwoot-vueapp.html.erb': '/app/app/views/layouts/vueapp.html.erb',
    'chatwoot-widget.html.erb': '/app/app/views/widgets/show.html.erb',
}
prepared = {}
for name, source in templates.items():
    layout = subprocess.check_output(
        ['docker', 'run', '--rm', '--network', 'none', '--entrypoint', 'cat', image, source],
        text=True,
    )
    if layout.count('</head>') != 1:
        raise SystemExit(f'Unexpected {source}: expected exactly one </head>')
    if stylesheet not in layout:
        layout = layout.replace('</head>', f'  {stylesheet}\n  </head>')
    if name == 'chatwoot-widget.html.erb':
        attribution = "disableBranding: <%= @web_widget.inbox.account.feature_enabled?('disable_branding') %>,"
        if layout.count(attribution) != 1:
            raise SystemExit('Unexpected widget branding flag in pinned Chatwoot template')
        layout = layout.replace(attribution, 'disableBranding: true,')
        scripts = '<script src="/brand/topics.js" defer></script>\n    <script src="/brand/widget-topics.js" defer></script>'
        layout = layout.replace('</head>', f'  {scripts}\n  </head>')
    prepared[name] = layout
for name, layout in prepared.items():
    pathlib.Path(name).write_text(layout)
    print('Prepared ' + name)