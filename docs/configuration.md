# Project configuration

LVGL Go works with its default settings. Add `lvgl-go.json` to the project folder when you need custom assets or build requirements. Changes apply when you restart the session. LVGL Pro maintains the C export; LVGL Go compiles it for the browser.

## Runtime options (optional)

For example, to preload file assets (images, fonts, media or data intended for the device):

```json
{
  "runtime": {
    "assetsDir": "assets",
    "assetPath": "A:/assets"
  }
}
```

| Option | Meaning |
| --- | --- |
| `lvglLibraryDir` | LVGL Pro’s versioned `libs` directory; detected automatically from `lvgl_version` in `project.xml`. The library version must match the project. |
| `lvglSourceDir` | Matching local LVGL checkout for a source build. |
| `defaults` | LVGL configuration defaults for a source build; requires `lvglSourceDir`. |
| `initialScreen` | Permanent screen variable to select if custom initialization leaves the default screen active. |
| `startScreen` | Exported constructor such as `screen_menu_photo_items_create`, called if initialization does not load a screen. |
| `width`, `height` | Logical display size overrides. |
| `assetsDir` | Dedicated public asset folder preloaded at `/assets`; source/configuration files and symlinks are rejected. |
| `assetPath` | Path passed to UI initialization. |

Paths are relative to the project folder and can use `${workspaceFolder}` or `${extensionDir}`. Embedded C image and font assets are included through the project’s source lists.

For projects with several screens created on demand, **Start Session** asks which screen to open and remembers the choice for that project. Use **Choose Starting Screen** in the dashboard to change it and rebuild. A single exported screen is selected automatically. `runtime.startScreen` sets an explicit project configuration.

When the compiled UI has multiple screens, the PWA also shows a **Screen** dropdown at the upper right of the preview, below the toolbar. It switches screens immediately in the running UI without rebuilding or downloading again. The next build still starts from the configured starting screen.

Hardware frames and display targets come directly from `project.xml`; no `lvgl-go.json` options are needed. See [Hardware frames](hardware-frames.md).

Turn on **View → Console** to show `LV_LOG_USER` output, stdout/stderr, and WASM/SDL diagnostics, including reported assertion failures. It starts hidden and retains startup logs. No log-level setting is needed.

Turn on **View → Memory** for live allocation measurements and an optional reference budget. Source builds with LVGL's built-in allocator also expose pool statistics. See [Memory monitor](memory.md) for firmware comparisons.

For a custom LVGL source build:

```json
{
  "runtime": {
    "lvglSourceDir": "/path/to/lvgl",
    "defaults": "browser-lv-conf.defaults"
  }
}
```

## Emscripten SDK

Managed builds run `cmake -G Ninja` with the Emscripten CMake toolchain file, as LVGL Pro does, rather than `emcmake`. The VS Code setting `lvglGo.emsdkPath` selects the emsdk folder (the one containing `upstream/emscripten`). Leave it empty to use the emsdk LVGL Pro installs, then `$EMSDK`, then `emcc` on `PATH`. The session output names the Emscripten in use.

## 3D (glTF) widgets

LVGL Pro's stock libraries are built without the glTF widget. A UI with 3D widgets needs an LVGL built with `LV_USE_GLTF`, `LV_USE_OPENGLES` and `LV_USE_3DTEXTURE`, together with its `libfastgltf.a`, `libwebp.a` and `libsharpyuv.a` in the same `lib` folder. That can be patched LVGL Pro resources, or a public LVGL build named by `runtime.lvglLibraryDir`. LVGL Go then links those libraries and enables WebGL 2. Other UIs are unaffected: unused libraries add nothing, and WebGL 1 stays available.

LVGL's software renderer cannot draw 3D, so the project draws its 3D widgets itself: it creates a WebGL 2 context on a canvas of its own and adds a draw unit for `LV_DRAW_TASK_TYPE_3D` tasks. LVGL Go defines `LVGL_GO_PREVIEW` for project code, as LVGL Pro's preview defines `LV_EDITOR_PREVIEW`, so that code can be enabled in both previews. SDL presents the display through WebGL in a context of its own. LVGL Go makes the project's context current again after SDL draws, so the project's 3D code can keep its context current without switching back and forth.

The preview's file system has no project folders: embed models and environment images in the build and write them to the file system at startup.

## Custom build commands (advanced)

To use your own browser build, set `build` to an array of commands and `outputDir` to the resulting bundle directory. Each command has a `command`, an `args` array, and optional `cwd` and `env` properties.

For example, to use a project's existing browser target:

```json
{
  "outputDir": "${buildDir}/bin",
  "build": [
    {
      "command": "emcmake",
      "args": ["cmake", "-S", "${projectDir}/sim", "-B", "${buildDir}"]
    },
    {
      "command": "cmake",
      "args": ["--build", "${buildDir}", "--parallel", "4"]
    }
  ]
}
```

Commands execute in order, with one build at a time. When LVGL Go finds an Emscripten SDK (see the README's requirements), its folders are added to `PATH` and `EMSDK`/`EM_CONFIG` are set for these commands, so `emcmake` and `emcc` resolve without further setup. On Windows, `.bat` and `.cmd` commands such as `emcmake` run through `cmd.exe`. The watcher waits for a 900 ms quiet period by default; `debounceMs` changes that interval and `watch: false` disables automatic builds.

Command placeholders include `${workspaceFolder}`, `${projectDir}`, `${buildDir}`, `${extensionDir}` and `${env:NAME}`. Commands run without a shell and require a trusted workspace.

The extension manages its preview port and, in Internet mode, its HTTPS tunnel automatically. Check **Local network** in the dashboard for a direct LAN preview over HTTPS; no project configuration is needed. For an advanced self-hosted Internet-mode deployment, see [PWA hosting](hosting.md).

Managed builds read `lvgl_version` on every build and use the matching installed LVGL Pro WebAssembly library. Both the older `include/lvgl/lv_conf.h` layout and the LVGL 9.6 `include/lvgl/config/lv_conf.h` layout are supported. Projects without `lvgl_version` retain the legacy 9.5.0 default; set the attribute in LVGL Pro when migrating them.
