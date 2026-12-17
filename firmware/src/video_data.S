.section .rodata.video_data, "a", %progbits
.align 4
.global video_frames_bin
video_frames_bin:
    .incbin MEDIA_BIN_PATH
