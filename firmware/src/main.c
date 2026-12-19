#include <eadk.h>
#include <stdbool.h>
#include <stdint.h>
#include <string.h>
#include "tjpgd.h"
#include "media_data.h"
#include <app_name.h>

const char eadk_app_name[] __attribute__((section(".rodata.eadk_app_name"))) = APP_NAME;
const uint32_t eadk_api_level __attribute__((section(".rodata.eadk_api_level"))) = 0;

#define SCALE_NONE 0u
#define SCALE_2X   1u
#define SCALE_4_3  2u

/* 4-part zero-copy virtual JPEG input stream:
   [shared SOI+DQT+DHT] + [dynamic SOF0+SOS] + [entropy body] + [EOI] */
typedef struct {
  const uint8_t *parts[4];
  uint32_t lens[4];
  uint8_t part_idx;
  uint32_t part_pos;

  /* Output decoding context */
  bool is_pframe;
  uint8_t scale_mode;
  uint16_t src_w;
  uint16_t src_h;
  const uint8_t *tile_mask;
  uint16_t tile_count;
  uint16_t tile_cols;
  uint16_t tile_cursor;
  bool vblank_done;

  /* Seamless strip-buffered bilinear upscaling state */
  uint16_t out_strip_y;
  uint16_t out_buf_rows;
  eadk_color_t *h_prev;
  eadk_color_t *h_cur;

  /* Gallery 2x zoom viewport (16-pixel aligned crop window in 320x240) */
  bool zoom_2x;
  uint16_t zoom_x;
  uint16_t zoom_y;
} decode_ctx_t;

/* 12.8 KB 4-byte aligned workspace for TJpgDec JD_FASTDECODE=2 */
static uint32_t jd_workspace[3200];

/* 16-row full-width RGB565 strip buffer (10 KB) for tear-free 320x240 LCD pushes */
static eadk_color_t strip_buf[MEDIA_WIDTH * 16];

/* 16-row source strip buffer (7.68 KB) for seamless 240x180 & 160x120 upscaling */
static eadk_color_t src_strip_buf[240 * 16];

/* Two horizontally-upscaled 320-pixel rows (1.28 KB) for seamless vertical interpolation */
static eadk_color_t h_line_a[MEDIA_WIDTH];
static eadk_color_t h_line_b[MEDIA_WIDTH];

/* 32x32 RGB565 tile buffer (2 KB) for 2x bilinear upscaling of 16x16 P-frame MCUs */
static eadk_color_t tile_up_buf[32 * 32];

static const uint8_t JPEG_EOI[2] = {0xFF, 0xD9};

/* 3-instruction branchless RGB565 50/50 average */
static inline eadk_color_t avg565(eadk_color_t a, eadk_color_t b) {
  return (eadk_color_t)((a & b) + (((a ^ b) & 0xF7DEu) >> 1));
}

/* Horizontal bilinear 2x upscale: 160 -> 320 */
static void h_upscale_2x(const eadk_color_t *src, eadk_color_t *dst) {
  for (uint16_t x = 0; x < 159; x++) {
    eadk_color_t c0 = src[x];
    eadk_color_t c1 = src[x + 1];
    dst[x * 2]     = c0;
    dst[x * 2 + 1] = avg565(c0, c1);
  }
  dst[318] = src[159];
  dst[319] = src[159];
}

/* Horizontal bilinear 4/3x upscale: 240 -> 320 (exact 0.75-pixel uniform sampling) */
static void h_upscale_4_3(const eadk_color_t *src, eadk_color_t *dst) {
  for (uint16_t k = 0; k < 80; k++) {
    uint16_t sx = (uint16_t)(k * 3);
    uint16_t dx = (uint16_t)(k * 4);
    eadk_color_t p0 = src[sx];
    eadk_color_t p1 = src[sx + 1];
    eadk_color_t p2 = src[sx + 2];
    eadk_color_t p3 = (sx + 3 < 240) ? src[sx + 3] : p2;

    dst[dx]     = p0;
    dst[dx + 1] = avg565(p1, avg565(p0, p1));
    dst[dx + 2] = avg565(p1, p2);
    dst[dx + 3] = avg565(p2, avg565(p2, p3));
  }
}

static void flush_out_strip(decode_ctx_t *ctx) {
  if (ctx->out_buf_rows == 0) {
    return;
  }
  if (!ctx->vblank_done) {
    eadk_display_wait_for_vblank();
    ctx->vblank_done = true;
  }
  eadk_rect_t r = {0, ctx->out_strip_y, MEDIA_WIDTH, ctx->out_buf_rows};
  eadk_display_push_rect(r, strip_buf);
  ctx->out_strip_y += ctx->out_buf_rows;
  ctx->out_buf_rows = 0;
}

static eadk_color_t *alloc_out_row(decode_ctx_t *ctx) {
  if (ctx->out_buf_rows >= 16) {
    flush_out_strip(ctx);
  }
  eadk_color_t *row = &strip_buf[(uint32_t)ctx->out_buf_rows * MEDIA_WIDTH];
  ctx->out_buf_rows++;
  return row;
}

static void emit_scaled_source_row(decode_ctx_t *ctx, const eadk_color_t *src_row, uint16_t src_y) {
  eadk_color_t *cur = ctx->h_cur;
  eadk_color_t *prev = ctx->h_prev;

  if (ctx->scale_mode == SCALE_2X) {
    h_upscale_2x(src_row, cur);
    if (src_y == 0) {
      memcpy(alloc_out_row(ctx), cur, MEDIA_WIDTH * sizeof(eadk_color_t));
    } else {
      eadk_color_t *mid = alloc_out_row(ctx);
      for (uint16_t x = 0; x < MEDIA_WIDTH; x++) {
        mid[x] = avg565(prev[x], cur[x]);
      }
      memcpy(alloc_out_row(ctx), cur, MEDIA_WIDTH * sizeof(eadk_color_t));
    }
    if (src_y == ctx->src_h - 1) {
      memcpy(alloc_out_row(ctx), cur, MEDIA_WIDTH * sizeof(eadk_color_t));
      flush_out_strip(ctx);
    }
  } else {
    /* SCALE_4_3: 240x180 -> 320x240 */
    h_upscale_4_3(src_row, cur);
    if (src_y == 0) {
      memcpy(alloc_out_row(ctx), cur, MEDIA_WIDTH * sizeof(eadk_color_t));
    } else {
      uint16_t mod3 = (uint16_t)(src_y % 3);
      if (mod3 == 1) {
        eadk_color_t *dst = alloc_out_row(ctx);
        for (uint16_t x = 0; x < MEDIA_WIDTH; x++) {
          dst[x] = avg565(cur[x], avg565(prev[x], cur[x]));
        }
      } else if (mod3 == 2) {
        eadk_color_t *dst = alloc_out_row(ctx);
        for (uint16_t x = 0; x < MEDIA_WIDTH; x++) {
          dst[x] = avg565(prev[x], cur[x]);
        }
      } else {
        eadk_color_t *dst = alloc_out_row(ctx);
        for (uint16_t x = 0; x < MEDIA_WIDTH; x++) {
          dst[x] = avg565(prev[x], avg565(prev[x], cur[x]));
        }
        memcpy(alloc_out_row(ctx), cur, MEDIA_WIDTH * sizeof(eadk_color_t));
      }
    }
    if (src_y == ctx->src_h - 1) {
      memcpy(alloc_out_row(ctx), cur, MEDIA_WIDTH * sizeof(eadk_color_t));
      flush_out_strip(ctx);
    }
  }

  ctx->h_prev = cur;
  ctx->h_cur = prev;
}

/* Bilinear 2x upscale of a single (w x h) RGB565 P-frame MCU (w<=16, h<=16) into dst */
static void upscale_2x_bilinear_tile(const eadk_color_t *src, uint16_t w, uint16_t h,
                                     eadk_color_t *dst, uint16_t dst_stride) {
  for (uint16_t y = 0; y < h; y++) {
    uint16_t y1 = (y + 1 < h) ? (uint16_t)(y + 1) : y;
    const eadk_color_t *r0 = &src[(uint32_t)y * w];
    const eadk_color_t *r1 = &src[(uint32_t)y1 * w];
    eadk_color_t *d0 = &dst[(uint32_t)(y * 2) * dst_stride];
    eadk_color_t *d1 = &dst[(uint32_t)(y * 2 + 1) * dst_stride];

    for (uint16_t x = 0; x < w; x++) {
      uint16_t x1 = (x + 1 < w) ? (uint16_t)(x + 1) : x;
      eadk_color_t c00 = r0[x];
      eadk_color_t c10 = r0[x1];
      eadk_color_t c01 = r1[x];
      eadk_color_t c11 = r1[x1];

      eadk_color_t h0 = avg565(c00, c10);
      eadk_color_t v0 = avg565(c00, c01);
      eadk_color_t d = avg565(h0, avg565(c01, c11));

      uint16_t dx = (uint16_t)(x * 2);
      d0[dx] = c00;
      d0[dx + 1] = h0;
      d1[dx] = v0;
      d1[dx + 1] = d;
    }
  }
}

static size_t jpeg_in_func(JDEC *jd, uint8_t *buff, size_t nbyte) {
  decode_ctx_t *ctx = (decode_ctx_t *)jd->device;
  size_t total_read = 0;

  while (total_read < nbyte && ctx->part_idx < 4) {
    uint32_t part_len = ctx->lens[ctx->part_idx];
    uint32_t rem = part_len - ctx->part_pos;
    if (rem == 0) {
      ctx->part_idx++;
      ctx->part_pos = 0;
      continue;
    }
    size_t chunk = nbyte - total_read;
    if (chunk > rem) {
      chunk = rem;
    }
    if (buff) {
      memcpy(buff + total_read, ctx->parts[ctx->part_idx] + ctx->part_pos, chunk);
    }
    ctx->part_pos += (uint32_t)chunk;
    total_read += chunk;
  }

  return total_read;
}

static int jpeg_out_func(JDEC *jd, void *bitmap, JRECT *rect) {
  decode_ctx_t *ctx = (decode_ctx_t *)jd->device;
  uint16_t w = (uint16_t)(rect->right - rect->left + 1);
  uint16_t h = (uint16_t)(rect->bottom - rect->top + 1);
  const eadk_color_t *src = (const eadk_color_t *)bitmap;

  if (ctx->is_pframe) {
    /* Scan tile bitmask for the next changed tile */
    while (ctx->tile_cursor < ctx->tile_count) {
      uint16_t idx = ctx->tile_cursor++;
      if (ctx->tile_mask[idx >> 3] & (uint8_t)(1u << (idx & 7))) {
        if (!ctx->vblank_done) {
          eadk_display_wait_for_vblank();
          ctx->vblank_done = true;
        }
        uint16_t col = (uint16_t)(idx % ctx->tile_cols);
        uint16_t row = (uint16_t)(idx / ctx->tile_cols);

        if (ctx->scale_mode == SCALE_2X) {
          uint16_t tx = (uint16_t)(col * 32);
          uint16_t ty = (uint16_t)(row * 32);
          uint16_t eff_h = (uint16_t)(ty + 32 > MEDIA_HEIGHT ? (MEDIA_HEIGHT - ty) / 2 : 16);
          if (eff_h > h) {
            eff_h = h;
          }
          upscale_2x_bilinear_tile(src, w, eff_h, tile_up_buf, 32);
          eadk_rect_t r = {tx, ty, (uint16_t)(w * 2), (uint16_t)(eff_h * 2)};
          eadk_display_push_rect(r, tile_up_buf);
        } else {
          uint16_t tx = (uint16_t)(col * 16);
          uint16_t ty = (uint16_t)(row * 16);
          eadk_rect_t r = {tx, ty, w, h};
          eadk_display_push_rect(r, src);
        }
        return 1;
      }
    }
    /* Ignore trailing dummy padding MCUs in the last atlas row */
    return 1;
  }

  /* Keyframe (I-frame) seamless strip-buffered bilinear upscaling (160x120 -> 320x240 or 240x180 -> 320x240) */
  if (ctx->scale_mode != SCALE_NONE) {
    for (uint16_t row = 0; row < h; row++) {
      memcpy(&src_strip_buf[(uint32_t)row * ctx->src_w + rect->left],
             &src[(uint32_t)row * w],
             (size_t)w * sizeof(eadk_color_t));
    }
    if (rect->right == ctx->src_w - 1) {
      for (uint16_t row = 0; row < h; row++) {
        emit_scaled_source_row(ctx, &src_strip_buf[(uint32_t)row * ctx->src_w], (uint16_t)(rect->top + row));
      }
    }
    return 1;
  }

  /* Gallery 2x zoom viewport: upscale matching 16x16 MCUs directly to LCD */
  if (ctx->zoom_2x) {
    if (rect->left < ctx->zoom_x || rect->top < ctx->zoom_y ||
        rect->right < ctx->zoom_x || rect->left >= ctx->zoom_x + 160 ||
        rect->bottom < ctx->zoom_y || rect->top >= ctx->zoom_y + 120) {
      return 1;
    }
    if (!ctx->vblank_done) {
      eadk_display_wait_for_vblank();
      ctx->vblank_done = true;
    }
    uint16_t eff_w = w;
    uint16_t eff_h = h;
    if (rect->left + eff_w > ctx->zoom_x + 160) {
      eff_w = (uint16_t)(ctx->zoom_x + 160 - rect->left);
    }
    if (rect->top + eff_h > ctx->zoom_y + 120) {
      eff_h = (uint16_t)(ctx->zoom_y + 120 - rect->top);
    }
    if (eff_w > 16) eff_w = 16;
    if (eff_h > 16) eff_h = 16;
    upscale_2x_bilinear_tile(src, eff_w, eff_h, tile_up_buf, (uint16_t)(eff_w * 2));
    eadk_rect_t r = {
      (uint16_t)((rect->left - ctx->zoom_x) * 2),
      (uint16_t)((rect->top - ctx->zoom_y) * 2),
      (uint16_t)(eff_w * 2),
      (uint16_t)(eff_h * 2)
    };
    eadk_display_push_rect(r, tile_up_buf);
    return 1;
  }

  /* Native 320x240 strip-buffered push */
  for (uint16_t row = 0; row < h; row++) {
    memcpy(&strip_buf[(uint32_t)row * MEDIA_WIDTH + rect->left],
           &src[(uint32_t)row * w],
           (size_t)w * sizeof(eadk_color_t));
  }

  if (rect->right == MEDIA_WIDTH - 1) {
    if (!ctx->vblank_done) {
      eadk_display_wait_for_vblank();
      ctx->vblank_done = true;
    }
    eadk_rect_t r = {0, rect->top, MEDIA_WIDTH, h};
    eadk_display_push_rect(r, strip_buf);
  }

  return 1;
}

static void build_sof0_sos(uint8_t out[33], uint16_t w, uint16_t h) {
  static const uint8_t tmpl[33] = {
    /* SOF0 (19 bytes): 8-bit, YUV 4:2:0 (Y=2x2 Q0, Cb=1x1 Q1, Cr=1x1 Q1) */
    0xFF, 0xC0, 0x00, 0x11, 0x08,
    0x00, 0x00, /* height */
    0x00, 0x00, /* width  */
    0x03,
    0x01, 0x22, 0x00,
    0x02, 0x11, 0x01,
    0x03, 0x11, 0x01,
    /* SOS (14 bytes): standard 3-component baseline scan */
    0xFF, 0xDA, 0x00, 0x0C, 0x03,
    0x01, 0x00,
    0x02, 0x11,
    0x03, 0x11,
    0x00, 0x3F, 0x00
  };
  memcpy(out, tmpl, 33);
  out[5] = (uint8_t)(h >> 8);
  out[6] = (uint8_t)(h & 0xFF);
  out[7] = (uint8_t)(w >> 8);
  out[8] = (uint8_t)(w & 0xFF);
}

static void render_frame_ext(const media_header_t *hdr, uint32_t index, bool zoom_2x, uint16_t zoom_x, uint16_t zoom_y) {
  const media_frame_entry_t *ent = &hdr->frames[index];
  uint32_t lf = ent->length_and_flags;
  uint32_t payload_len = lf & FRAME_LEN_MASK;
  bool is_keyframe = (lf & FRAME_FLAG_KEYFRAME) != 0;
  bool shared_hdr = (lf & FRAME_FLAG_SHARED_HDR) != 0;
  uint8_t scale_mode = SCALE_NONE;
  if (hdr->flags & MEDIA_FLAG_SCALE_4_3) {
    scale_mode = SCALE_4_3;
  } else if (hdr->flags & MEDIA_FLAG_SCALE_2X) {
    scale_mode = SCALE_2X;
  }

  if (payload_len == 0) {
    /* Skip / duplicate frame: keep LCD GRAM untouched */
    return;
  }

  const uint8_t *payload = video_frames_bin + ent->offset;
  uint8_t sof_sos[33];
  decode_ctx_t ctx;
  memset(&ctx, 0, sizeof(ctx));
  ctx.scale_mode = scale_mode;
  ctx.src_w = (scale_mode == SCALE_2X) ? 160 : (scale_mode == SCALE_4_3 ? 240 : MEDIA_WIDTH);
  ctx.src_h = (scale_mode == SCALE_2X) ? 120 : (scale_mode == SCALE_4_3 ? 180 : MEDIA_HEIGHT);
  ctx.h_prev = h_line_a;
  ctx.h_cur = h_line_b;
  ctx.zoom_2x = zoom_2x && (scale_mode == SCALE_NONE);
  ctx.zoom_x = zoom_x;
  ctx.zoom_y = zoom_y;

  if (!shared_hdr) {
    /* Standard self-contained full JPEG (Gallery or full-JPEG fallback) */
    ctx.is_pframe = false;
    ctx.parts[0] = payload;
    ctx.lens[0] = payload_len;
  } else if (is_keyframe) {
    /* Shared-header Keyframe (I-frame) */
    ctx.is_pframe = false;
    build_sof0_sos(sof_sos, ctx.src_w, ctx.src_h);
    ctx.parts[0] = video_frames_bin + hdr->shared_tables_offset;
    ctx.lens[0] = hdr->shared_tables_len;
    ctx.parts[1] = sof_sos;
    ctx.lens[1] = 33;
    ctx.parts[2] = payload;
    ctx.lens[2] = payload_len;
    ctx.parts[3] = JPEG_EOI;
    ctx.lens[3] = 2;
  } else {
    /* Shared-header Tile-Delta P-frame (supported for 320x240 and 160x120) */
    if (scale_mode == SCALE_4_3) {
      return;
    }
    uint16_t grid_cols = (scale_mode == SCALE_2X) ? 10 : 20;
    uint16_t grid_rows = (scale_mode == SCALE_2X) ? 8 : 15;
    uint16_t n_tiles = (uint16_t)(grid_cols * grid_rows);
    uint32_t mask_bytes = (uint32_t)((n_tiles + 7) >> 3);

    if (payload_len <= 4 + mask_bytes) {
      return;
    }

    uint16_t atlas_w = (uint16_t)((uint16_t)payload[0] | ((uint16_t)payload[1] << 8));
    uint16_t atlas_h = (uint16_t)((uint16_t)payload[2] | ((uint16_t)payload[3] << 8));
    if (atlas_w == 0 || atlas_h == 0) {
      return;
    }

    ctx.is_pframe = true;
    ctx.tile_mask = payload + 4;
    ctx.tile_count = n_tiles;
    ctx.tile_cols = grid_cols;
    ctx.tile_cursor = 0;

    build_sof0_sos(sof_sos, atlas_w, atlas_h);
    ctx.parts[0] = video_frames_bin + hdr->shared_tables_offset;
    ctx.lens[0] = hdr->shared_tables_len;
    ctx.parts[1] = sof_sos;
    ctx.lens[1] = 33;
    ctx.parts[2] = payload + 4 + mask_bytes;
    ctx.lens[2] = payload_len - (4 + mask_bytes);
    ctx.parts[3] = JPEG_EOI;
    ctx.lens[3] = 2;
  }

  JDEC jdec;
  memset(&jdec, 0, sizeof(jdec));
  jdec.swap = 0;

  if (jd_prepare(&jdec, jpeg_in_func, jd_workspace, sizeof(jd_workspace), &ctx) == JDR_OK) {
    jd_decomp(&jdec, jpeg_out_func, 0);
  }
}

static void render_frame_by_index(const media_header_t *hdr, uint32_t index) {
  render_frame_ext(hdr, index, false, 0, 0);
}

/* Reconstruct exact screen state at `target` by replaying from its preceding keyframe */
static void reconstruct_frame(const media_header_t *hdr, uint32_t target) {
  uint32_t kf = target;
  while (kf > 0 && !(hdr->frames[kf].length_and_flags & FRAME_FLAG_KEYFRAME)) {
    kf--;
  }
  for (uint32_t i = kf; i <= target; i++) {
    render_frame_by_index(hdr, i);
  }
}

/* Find nearest keyframe when seeking forward/backward in P-frame video */
static uint32_t snap_to_keyframe(const media_header_t *hdr, uint32_t target) {
  uint32_t kf = target;
  while (kf > 0 && !(hdr->frames[kf].length_and_flags & FRAME_FLAG_KEYFRAME)) {
    kf--;
  }
  return kf;
}

static char *append_uint(char *p, char *end, uint32_t val) {
  char digits[12];
  int n = 0;
  if (val == 0) {
    digits[n++] = '0';
  } else {
    while (val > 0 && n < 10) {
      digits[n++] = (char)('0' + (val % 10));
      val /= 10;
    }
  }
  while (n > 0 && p < end) {
    *p++ = digits[--n];
  }
  return p;
}

static char *append_str(char *p, char *end, const char *s) {
  while (*s && p < end) {
    *p++ = *s++;
  }
  return p;
}

static void draw_bottom_pill(const char *text) {
  if (!text || !text[0]) {
    return;
  }
  size_t len = strlen(text);
  if (len > 42) {
    len = 42;
  }
  char clipped[44];
  memcpy(clipped, text, len);
  clipped[len] = '\0';

  uint16_t text_w = (uint16_t)(len * 7);
  uint16_t bg_w = (uint16_t)(text_w + 12);
  if (bg_w > MEDIA_WIDTH) {
    bg_w = MEDIA_WIDTH;
  }
  uint16_t x = (uint16_t)((MEDIA_WIDTH - text_w) / 2);
  uint16_t bg_x = (uint16_t)((MEDIA_WIDTH - bg_w) / 2);

  eadk_rect_t bg = {bg_x, 217, bg_w, 20};
  eadk_display_push_rect_uniform(bg, eadk_color_black);
  eadk_display_draw_string(clipped, (eadk_point_t){x, 220}, false, eadk_color_white, eadk_color_black);
}

static void draw_top_badge(const char *text) {
  size_t len = strlen(text);
  uint16_t text_w = (uint16_t)(len * 7);
  uint16_t bg_w = (uint16_t)(text_w + 10);
  uint16_t bg_x = (uint16_t)(MEDIA_WIDTH - bg_w - 6);
  eadk_rect_t bg = {bg_x, 6, bg_w, 18};
  eadk_display_push_rect_uniform(bg, eadk_color_black);
  eadk_display_draw_string(text, (eadk_point_t){(uint16_t)(bg_x + 5), 8}, false, eadk_color_white, eadk_color_black);
}

static void draw_gallery_hud(const media_header_t *hdr, uint32_t index, bool slideshow) {
  char buf[48];
  char *p = buf;
  char *end = buf + sizeof(buf) - 1;

  p = append_uint(p, end, index + 1);
  p = append_str(p, end, "/");
  p = append_uint(p, end, hdr->frame_count);

  if (slideshow) {
    p = append_str(p, end, " [AUTO]");
  }

  uint32_t cap_off = hdr->frames[index].caption_offset;
  if (cap_off != 0) {
    const char *cap = (const char *)(video_frames_bin + cap_off);
    if (cap[0] != '\0') {
      p = append_str(p, end, " - ");
      p = append_str(p, end, cap);
    }
  }
  *p = '\0';
  draw_bottom_pill(buf);
}

static void draw_seek_bar(uint32_t frame, uint32_t frame_count) {
  if (frame_count <= 1) {
    return;
  }
  uint16_t fill_w = (uint16_t)(((uint64_t)(frame + 1) * (MEDIA_WIDTH - 16)) / frame_count);
  eadk_rect_t bg = {8, 232, MEDIA_WIDTH - 16, 4};
  eadk_display_push_rect_uniform(bg, eadk_color_black);
  if (fill_w > 0) {
    eadk_rect_t fg = {8, 232, fill_w, 4};
    eadk_display_push_rect_uniform(fg, eadk_color_white);
  }
}

static uint32_t frame_repeat_ticks(const media_header_t *hdr, uint32_t index) {
  return ((hdr->frames[index].length_and_flags & FRAME_REPEAT_MASK) >> FRAME_REPEAT_SHIFT) + 1u;
}

static int run_video_mode(const media_header_t *hdr) {
  static const uint16_t speed_num[4] = {200, 100, 67, 50}; /* 0.5x, 1x, 1.5x, 2x frame_ms scale (%) */
  static const char *const speed_labels[4] = {"x0.5", "x1", "x1.5", "x2"};

  uint32_t frame_count = hdr->frame_count;
  uint32_t base_ms = hdr->frame_ms ? hdr->frame_ms : 71;
  bool loop = (hdr->flags & MEDIA_FLAG_LOOP) != 0;
  uint32_t skip_step = (2000 / base_ms);
  if (skip_step < 1) {
    skip_step = 1;
  }

  uint32_t frame = 0;
  uint8_t speed_idx = 1; /* 1x */
  bool paused = false;
  bool dirty = true;
  bool need_reconstruct = false;
  uint64_t hud_until = 0;
  bool show_seek_hud = false;
  const char *temp_badge = NULL;
  eadk_keyboard_state_t prev_kbd = eadk_keyboard_scan();

  while (true) {
    uint64_t t0 = eadk_timing_millis();
    uint32_t eff_frame_ms = (base_ms * speed_num[speed_idx]) / 100u;
    if (eff_frame_ms < 16u) {
      eff_frame_ms = 16u;
    }
    uint32_t hold_ms = eff_frame_ms * frame_repeat_ticks(hdr, frame);

    if (dirty) {
      if (need_reconstruct) {
        reconstruct_frame(hdr, frame);
        need_reconstruct = false;
      } else {
        render_frame_by_index(hdr, frame);
      }
      uint32_t cap_off = hdr->frames[frame].caption_offset;
      if (cap_off != 0) {
        draw_bottom_pill((const char *)(video_frames_bin + cap_off));
      }
      if (show_seek_hud && t0 < hud_until) {
        draw_seek_bar(frame, frame_count);
      }
      if (paused) {
        draw_top_badge("PAUSE");
      } else if (temp_badge && t0 < hud_until) {
        draw_top_badge(temp_badge);
      }
      dirty = false;
    }

    while (true) {
      uint64_t now = eadk_timing_millis();
      if ((show_seek_hud || temp_badge) && now >= hud_until) {
        show_seek_hud = false;
        temp_badge = NULL;
        need_reconstruct = true;
        dirty = true;
        break;
      }

      eadk_keyboard_state_t kbd = eadk_keyboard_scan();
      eadk_keyboard_state_t pressed = kbd & ~prev_kbd;
      prev_kbd = kbd;

      if (eadk_keyboard_key_down(kbd, eadk_key_home) ||
          eadk_keyboard_key_down(kbd, eadk_key_back)) {
        return 0;
      }

      if (eadk_keyboard_key_down(pressed, eadk_key_ok) ||
          eadk_keyboard_key_down(pressed, eadk_key_exe)) {
        paused = !paused;
        dirty = true;
        if (!paused) {
          need_reconstruct = true;
        }
        break;
      }

      if (eadk_keyboard_key_down(pressed, eadk_key_up)) {
        if (speed_idx < 3) {
          speed_idx++;
        }
        temp_badge = speed_labels[speed_idx];
        hud_until = now + 950;
        need_reconstruct = true;
        dirty = true;
        break;
      }

      if (eadk_keyboard_key_down(pressed, eadk_key_down)) {
        if (speed_idx > 0) {
          speed_idx--;
        }
        temp_badge = speed_labels[speed_idx];
        hud_until = now + 950;
        need_reconstruct = true;
        dirty = true;
        break;
      }

      if (eadk_keyboard_key_down(pressed, eadk_key_right)) {
        if (paused) {
          frame = (frame + 1) % frame_count;
          need_reconstruct = (frame == 0) ? false : !(hdr->frames[frame].length_and_flags & FRAME_FLAG_KEYFRAME);
        } else {
          uint32_t next_f = (frame + skip_step) % frame_count;
          uint32_t snapped = snap_to_keyframe(hdr, next_f);
          frame = (snapped == frame && next_f > frame) ? next_f : snapped;
          need_reconstruct = !(hdr->frames[frame].length_and_flags & FRAME_FLAG_KEYFRAME);
        }
        show_seek_hud = true;
        hud_until = now + 1000;
        dirty = true;
        break;
      }

      if (eadk_keyboard_key_down(pressed, eadk_key_left)) {
        uint32_t step = paused ? 1 : skip_step;
        uint32_t prev_f = (frame + frame_count - (step % frame_count)) % frame_count;
        frame = paused ? prev_f : snap_to_keyframe(hdr, prev_f);
        need_reconstruct = !(hdr->frames[frame].length_and_flags & FRAME_FLAG_KEYFRAME);
        show_seek_hud = true;
        hud_until = now + 1000;
        dirty = true;
        break;
      }

      if (!paused) {
        uint64_t elapsed = now - t0;
        if (elapsed >= hold_ms) {
          if (frame + 1 < frame_count) {
            frame++;
            dirty = true;
          } else if (loop) {
            frame = 0;
            dirty = true;
          } else {
            paused = true;
            dirty = true;
          }
          break;
        }
        uint64_t remaining = hold_ms - elapsed;
        eadk_timing_msleep(remaining > 8 ? 8 : (uint32_t)remaining);
      } else {
        eadk_timing_msleep(16);
      }
    }
  }
}

static int run_gallery_mode(const media_header_t *hdr) {
  uint32_t count = hdr->frame_count;
  uint32_t slide_ms = hdr->frame_ms >= 500 ? hdr->frame_ms : 3000;
  bool show_hud = (hdr->flags & MEDIA_FLAG_SHOW_HUD) != 0;
  bool slideshow = (hdr->flags & MEDIA_FLAG_SLIDESHOW) != 0;

  uint32_t index = 0;
  bool zoom_2x = false;
  uint16_t zoom_x = 80;
  uint16_t zoom_y = 60;
  bool dirty = true;
  uint64_t last_slide_t = eadk_timing_millis();
  eadk_keyboard_state_t prev_kbd = eadk_keyboard_scan();

  while (true) {
    if (dirty) {
      bool is_kf = (hdr->frames[index].length_and_flags & FRAME_FLAG_KEYFRAME) != 0;
      if (zoom_2x && is_kf) {
        render_frame_ext(hdr, index, true, zoom_x, zoom_y);
        draw_top_badge("x2");
      } else {
        zoom_2x = false;
        if (is_kf) {
          render_frame_by_index(hdr, index);
        } else {
          reconstruct_frame(hdr, index);
        }
        if (show_hud) {
          draw_gallery_hud(hdr, index, slideshow);
        }
      }
      dirty = false;
      last_slide_t = eadk_timing_millis();
    }

    eadk_keyboard_state_t kbd = eadk_keyboard_scan();
    eadk_keyboard_state_t pressed = kbd & ~prev_kbd;
    prev_kbd = kbd;

    if (eadk_keyboard_key_down(kbd, eadk_key_home) ||
        eadk_keyboard_key_down(kbd, eadk_key_back)) {
      return 0;
    }

    if (eadk_keyboard_key_down(pressed, eadk_key_plus)) {
      if ((hdr->frames[index].length_and_flags & FRAME_FLAG_KEYFRAME) != 0) {
        zoom_2x = true;
        zoom_x = 80;
        zoom_y = 64;
        slideshow = false;
        dirty = true;
      }
    } else if (eadk_keyboard_key_down(pressed, eadk_key_minus)) {
      if (zoom_2x) {
        zoom_2x = false;
        dirty = true;
      }
    } else if (zoom_2x) {
      if (eadk_keyboard_key_down(pressed, eadk_key_right) && zoom_x + 32 <= 160) {
        zoom_x += 32;
        dirty = true;
      } else if (eadk_keyboard_key_down(pressed, eadk_key_left) && zoom_x >= 32) {
        zoom_x -= 32;
        dirty = true;
      } else if (eadk_keyboard_key_down(pressed, eadk_key_down) && zoom_y + 16 <= 112) {
        zoom_y += 16;
        dirty = true;
      } else if (eadk_keyboard_key_down(pressed, eadk_key_up) && zoom_y >= 16) {
        zoom_y -= 16;
        dirty = true;
      } else if (eadk_keyboard_key_down(pressed, eadk_key_ok)) {
        zoom_2x = false;
        dirty = true;
      }
    } else if (eadk_keyboard_key_down(pressed, eadk_key_right) ||
               eadk_keyboard_key_down(pressed, eadk_key_down)) {
      index = (index + 1) % count;
      dirty = true;
    } else if (eadk_keyboard_key_down(pressed, eadk_key_left) ||
               eadk_keyboard_key_down(pressed, eadk_key_up)) {
      index = (index + count - 1) % count;
      dirty = true;
    } else if (eadk_keyboard_key_down(pressed, eadk_key_ok)) {
      show_hud = !show_hud;
      dirty = true;
    } else if (eadk_keyboard_key_down(pressed, eadk_key_exe)) {
      slideshow = !slideshow;
      dirty = true;
    } else if (slideshow && count > 1) {
      if (eadk_timing_millis() - last_slide_t >= slide_ms) {
        index = (index + 1) % count;
        dirty = true;
      }
    }

    eadk_timing_msleep(16);
  }
}

int main(int argc, char *argv[]) {
  (void)argc;
  (void)argv;

  const media_header_t *hdr = (const media_header_t *)video_frames_bin;
  if (hdr->magic != MEDIA_MAGIC || hdr->frame_count == 0) {
    eadk_display_push_rect_uniform(eadk_screen_rect, eadk_color_black);
    eadk_display_draw_string("Aucun media charge", (eadk_point_t){90, 110}, false, eadk_color_white, eadk_color_black);
    while (true) {
      eadk_keyboard_state_t kbd = eadk_keyboard_scan();
      if (eadk_keyboard_key_down(kbd, eadk_key_home) ||
          eadk_keyboard_key_down(kbd, eadk_key_back)) {
        return 0;
      }
      eadk_timing_msleep(20);
    }
  }

  if (hdr->mode == MEDIA_MODE_GALLERY) {
    return run_gallery_mode(hdr);
  }
  return run_video_mode(hdr);
}
