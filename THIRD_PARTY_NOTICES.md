# Third-party notices

## T3 Code

Parts of the renderer UI (`apps/desktop/src/renderer`) adapt design tokens, class
recipes and small helpers from T3 Code (https://github.com/pingdotgg/t3code):

- project monogram + colour hash (`projectMonogram.ts`, `projectIdentity.ts`, `ProjectMonogram.tsx`)
- combobox search field, item and popup styles (`ui/combobox.tsx`, `dropdown-glass`)
- button, switch, input, select and kbd recipes (`ui/*.tsx`)
- composer controls and send button (`ComposerControl.tsx`, `ComposerPrimaryActions.tsx`)
- chat markdown and file-link styles (`index.css`)
- settings layout (`settingsLayout.tsx`, `SettingsGroup.tsx`)

```
MIT License

Copyright (c) 2026 T3 Tools Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Bundled binaries and native modules

The Windows build ships these unmodified third-party components:

| Component | Where in the build | License |
| --- | --- | --- |
| [scrcpy server](https://github.com/Genymobile/scrcpy) v5.0.1 (Copyright (C) 2018 Genymobile, Copyright (C) 2018-2026 Romain Vimont) | `resources/app/build/scrcpy-server-v5.0.1` | Apache License 2.0, full text in [`licenses/Apache-2.0.txt`](licenses/Apache-2.0.txt) |
| [Electron](https://github.com/electron/electron) | the app runtime (`Visual Workbench.exe`, `LICENSE`, `LICENSES.chromium.html`) | MIT (Chromium components: see `LICENSES.chromium.html`) |
| [node-pty](https://github.com/microsoft/node-pty) (`@lydell/node-pty` builds) | `resources/app/node_modules/@lydell` | MIT |
| [Koffi](https://github.com/Koromix/koffi) | `resources/app/node_modules/@koromix` | MIT |
| [rcedit](https://github.com/electron/rcedit) | `resources/app/build/tools/rcedit-x64.exe` | MIT |

All other npm dependencies are MIT, ISC, BSD-2-Clause or BSD-3-Clause; their license files ship inside
their package folders.
