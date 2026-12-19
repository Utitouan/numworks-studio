#ifndef MEDIA_DATA_H
#define MEDIA_DATA_H

#include <stdint.h>

#define MEDIA_WIDTH  320
#define MEDIA_HEIGHT 240
#define MEDIA_MAGIC  0x4E574D32u /* "NWM2" */

#define MEDIA_MODE_VIDEO   0u
#define MEDIA_MODE_GALLERY 1u

#define MEDIA_FLAG_LOOP      (1u << 0)
#define MEDIA_FLAG_SHOW_HUD  (1u << 1)
#define MEDIA_FLAG_SLIDESHOW (1u << 2)
#define MEDIA_FLAG_SCALE_2X  (1u << 3) /* 160x120 source upscaled 2x seamless bilinear RGB565 -> 320x240 */
#define MEDIA_FLAG_SCALE_4_3 (1u << 4) /* 240x180 source upscaled 4/3x seamless bilinear RGB565 -> 320x240 */

#define FRAME_LEN_MASK        0x00FFFFFFu
#define FRAME_FLAG_KEYFRAME   (1u << 24) /* 1 = full frame (I-frame), 0 = tile-delta (P-frame) */
#define FRAME_FLAG_SHARED_HDR (1u << 25) /* 1 = uses shared SOI+DQT+DHT tables + dynamic SOF0/SOS */
#define FRAME_REPEAT_SHIFT    26u        /* bits 26..31 = extra frame ticks to hold (0..63 -> 1..64 ticks) */
#define FRAME_REPEAT_MASK     0xFC000000u

typedef struct {
  uint32_t offset;           /* Byte offset from video_frames_bin to frame payload */
  uint32_t length_and_flags; /* bits 0..23 = payload bytes, bit 24 = KEYFRAME, bit 25 = SHARED_HDR */
  uint32_t caption_offset;   /* Byte offset to null-terminated ASCII string, or 0 */
} media_frame_entry_t;

typedef struct {
  uint32_t magic;
  uint32_t mode;                 /* MEDIA_MODE_VIDEO or MEDIA_MODE_GALLERY */
  uint32_t frame_count;
  uint32_t frame_ms;             /* Video frame interval (ms) or gallery slideshow delay (ms) */
  uint32_t flags;                /* MEDIA_FLAG_* */
  uint32_t shared_tables_offset; /* Offset to shared SOI+DQT+DHT bytes, or 0 */
  uint32_t shared_tables_len;    /* Byte length of shared SOI+DQT+DHT bytes */
  uint32_t reserved;
  media_frame_entry_t frames[];
} media_header_t;

extern const uint8_t video_frames_bin[];

#endif
