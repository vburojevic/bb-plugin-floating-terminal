# Nerd Font symbols

`fonts/nerd-symbols.woff2` carries Symbols Nerd Font Mono, served lazily by
`server.ts` at `/api/v1/plugins/floating-terminal/http/fonts/nerd-symbols.woff2`
with `Cache-Control: public, max-age=31536000, immutable` and referenced by
`fonts/nerd-symbols.css`.

It exists for devices that cannot have a Nerd Font installed. iOS is the case
that forced it: a shell that prints file icons (`eza --icons`, a powerline
prompt) renders every one of them as a tofu box there, and bb ships no Nerd Font
of its own. The family is listed **last** in the terminal's font stack and
restricted by `unicode-range`, so a machine with a real Nerd Font installed
keeps its own glyphs and never fetches or decodes this font.

Source: [Nerd Fonts](https://github.com/ryanoasis/nerd-fonts) `NerdFontsSymbolsOnly`,
MIT (see `LICENSE-nerd-fonts`). The icon sets it aggregates (Powerline, Font
Awesome, Devicons, Octicons, Codicons, Font Logos, Material Design Icons,
Weather Icons) carry their own upstream licenses, listed in that project.

## Rebuilding

```sh
curl -sSL -o symbols.zip \
  https://github.com/ryanoasis/nerd-fonts/releases/latest/download/NerdFontsSymbolsOnly.zip
unzip -o symbols.zip -d symbols
pip install fonttools brotli
pyftsubset symbols/SymbolsNerdFontMono-Regular.ttf \
  --unicodes='U+E000-F8FF,U+F0000-FFFFD,U+2600-27BF,U+2B00-2BFF,U+23FB-23FE,U+2665,U+26A1' \
  --layout-features='' --no-hinting --desubroutinize \
  --flavor=woff2 --output-file=fonts/nerd-symbols.woff2
```
