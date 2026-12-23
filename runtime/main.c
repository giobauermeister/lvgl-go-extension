#include <emscripten.h>
#include <emscripten/html5.h>
#include <SDL2/SDL.h>
#include "lvgl.h"
#include UI_HEADER
#include "screens.h"
#include "display.h"
#include "memory.h"

/* SDL presents LVGL's frames through WebGL. Code in the UI may draw with a WebGL
 * context of its own, such as a 3D widget's, and leave it current, while SDL
 * keeps drawing as if its context still were. After every refresh step, hand
 * the GL back to the UI's context and tell SDL that its own is no longer
 * current: SDL then switches back by itself before it draws again, wherever it
 * draws from (a flush, a window event or a resolution change). */
static SDL_Window * sdl_window;
static EMSCRIPTEN_WEBGL_CONTEXT_HANDLE sdl_gl;
static EMSCRIPTEN_WEBGL_CONTEXT_HANDLE ui_gl;

/* Emscripten keeps one cache of glGetString answers for all WebGL contexts, so
 * a UI's WebGL 2 context would read the version and extensions of SDL's WebGL 1
 * context, and load its GL functions for that. Give each context its own. */
EM_JS_DEPS(lvgl_go_gl, "$GL");
EM_JS(void, lvgl_go_gl_strings_per_context, (void), {
    var makeCurrent = GL.makeContextCurrent;
    GL.makeContextCurrent = (handle) => {
        var result = makeCurrent(handle);
        var context = GL.currentContext;
        if(context) {
            context.lvglGoStrings ||= [{}, {}];
            GL.stringCache = context.lvglGoStrings[0];
            GL.stringiCache = context.lvglGoStrings[1];
        }
        return result;
    };
});

static void share_gl(lv_event_t * event)
{
    (void)event;
    EMSCRIPTEN_WEBGL_CONTEXT_HANDLE current = emscripten_webgl_get_current_context();
    if(current && current != sdl_gl) ui_gl = current;
    if(!ui_gl || (current == ui_gl && SDL_GL_GetCurrentContext() == NULL)) return;
    SDL_GL_MakeCurrent(sdl_window, NULL);
    emscripten_webgl_make_context_current(ui_gl);
}

#ifdef UI_TARGET_REGISTRY
typedef struct {
    const char * name;
    int width;
    int height;
    unsigned target;
} lvgl_go_target_t;
#include UI_TARGET_REGISTRY

/* The page names the display to start on in its fragment: lvgl-go-display=<name>. */
EM_JS(int, lvgl_go_requested_target, (const char * names), {
    var name = new URLSearchParams(location.hash.slice(1)).get("lvgl-go-display");
    return JSON.parse(UTF8ToString(names)).indexOf(name);
});

/* Select a target before UI init, as firmware does: init picks the target's fonts,
 * images and styles, and the screens take its sizes when they are created. Without
 * a selection every target matches and the first one wins on any display. */
static const lvgl_go_target_t * select_target(void)
{
    int index = lvgl_go_requested_target(lvgl_go_target_names);
    for(int i = 0; index < 0 && i < lvgl_go_target_count; i++) {
        if(lvgl_go_targets[i].width == UI_WIDTH && lvgl_go_targets[i].height == UI_HEIGHT) index = i;
    }
    if(index < 0 || index >= lvgl_go_target_count) return NULL;
    LVGL_GO_SET_TARGET(lvgl_go_targets[index].target);
    return &lvgl_go_targets[index];
}
#endif

static void frame(void)
{
    lv_timer_handler();
    lvgl_go_screens_update();
}

int main(void)
{
    /* Pro's precompiled SDL driver requests software rendering. Prefer WebGL
     * for presenting its framebuffer, avoiding another full CPU alpha blend.
     * SDL tries its normal renderer selection if this backend is unavailable. */
    SDL_SetHint(SDL_HINT_RENDER_DRIVER, "opengles2");
    lvgl_go_gl_strings_per_context();
    lv_init();
    int width = UI_WIDTH, height = UI_HEIGHT;
#ifdef UI_TARGET_REGISTRY
    const lvgl_go_target_t * target = select_target();
    if(target) {
        width = target->width;
        height = target->height;
    }
#endif
    lv_display_t * display = lv_sdl_window_create(width, height);
    if(!display) return 1;
    sdl_gl = emscripten_webgl_get_current_context();
    if(sdl_gl) {
        sdl_window = lv_sdl_window_get_window(display);
        lv_display_add_event_cb(display, share_gl, LV_EVENT_REFR_START, NULL);
        lv_display_add_event_cb(display, share_gl, LV_EVENT_FLUSH_START, NULL);
        lv_display_add_event_cb(display, share_gl, LV_EVENT_FLUSH_FINISH, NULL);
    }
    lv_group_t * group = lv_group_create();
    lv_group_set_default(group);
    lv_indev_set_group(lv_sdl_mouse_create(), group);
    lv_indev_set_group(lv_sdl_mousewheel_create(), group);
    lv_indev_set_group(lv_sdl_keyboard_create(), group);
    lv_obj_t * default_screen = lv_screen_active();
    lvgl_go_memory_baseline();
    UI_INIT(UI_ASSET_PATH);
    lvgl_go_display_init(display);
#ifdef UI_INITIAL_SCREEN
    /* Custom initialization owns screen selection when it changes the active screen. */
    if(lv_screen_active() == default_screen && UI_INITIAL_SCREEN != NULL) {
        lv_screen_load(UI_INITIAL_SCREEN);
    }
#else
    (void)default_screen;
#endif
#ifdef UI_START_SCREEN
    if(lv_screen_active() == default_screen) {
        lv_obj_t * screen = UI_START_SCREEN();
        if(screen) {
            lvgl_go_track_screen(screen, UI_START_SCREEN);
            lv_screen_load(screen);
        }
    }
#endif
    lvgl_go_screens_update();
    emscripten_set_main_loop(frame, 0, 1);
    return 0;
}
