/* Fallback for lv_conf.h files that name <lvrt/assert_handler.h> in
 * LV_ASSERT_CUSTOM_INCLUDE, used only when the LVGL library folder has no such
 * header (for example a public LVGL build). LVGL requires the header to define
 * LV_ASSERT_HANDLER; assert.c implements the callback prebuilt archives call. */
#ifndef LVGL_GO_ASSERT_HANDLER_H
#define LVGL_GO_ASSERT_HANDLER_H

#ifdef __cplusplus
extern "C" {
#endif

void lvrt_assert_handler_cb(void);

#ifdef __cplusplus
}
#endif

#define LV_ASSERT_HANDLER lvrt_assert_handler_cb();

#endif /*LVGL_GO_ASSERT_HANDLER_H*/
