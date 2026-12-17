Q ?= @
CC = arm-none-eabi-gcc
BUILD_DIR ?= output
NWLINK = ./node_modules/.bin/nwlink
LINK_GC = 1
APP_NAME_DIR ?= src
MEDIA_BIN ?= src/sample_media.bin
ICON_PNG ?= src/icon.png
OUT_NWA ?= $(BUILD_DIR)/app.nwa

CFLAGS = -std=c99
CFLAGS += $(shell $(NWLINK) eadk-cflags-device)
CFLAGS += -O2 -g0 -Wall -I$(APP_NAME_DIR)
ASFLAGS = $(shell $(NWLINK) eadk-cflags-device) -g0 -DMEDIA_BIN_PATH='"$(MEDIA_BIN)"'

LDFLAGS = -Wl,--relocatable
LDFLAGS += -nostartfiles
LDFLAGS += --specs=nano.specs

ifeq ($(LINK_GC),1)
CFLAGS += -fdata-sections -ffunction-sections
LDFLAGS += -Wl,-e,main -Wl,-u,eadk_app_name -Wl,-u,eadk_app_icon -Wl,-u,eadk_api_level
LDFLAGS += -Wl,--gc-sections
endif

.PHONY: all build clean
all: build
build: $(OUT_NWA)

$(BUILD_DIR):
	mkdir -p $(BUILD_DIR)

$(BUILD_DIR)/main.o: src/main.c src/media_data.h src/tjpgd.h src/tjpgdcnf.h $(APP_NAME_DIR)/app_name.h | $(BUILD_DIR)
	@echo "CC $<"
	$(Q) $(CC) $(CFLAGS) -c $< -o $@

$(BUILD_DIR)/tjpgd.o: src/tjpgd.c src/tjpgd.h src/tjpgdcnf.h | $(BUILD_DIR)
	@echo "CC $<"
	$(Q) $(CC) $(CFLAGS) -c $< -o $@

$(BUILD_DIR)/video_data.o: src/video_data.S $(MEDIA_BIN) | $(BUILD_DIR)
	@echo "AS $<"
	$(Q) $(CC) $(ASFLAGS) -c $< -o $@

$(BUILD_DIR)/icon.o: $(ICON_PNG) | $(BUILD_DIR)
	@echo "ICON $<"
	$(Q) $(NWLINK) png-icon-o $< $@

$(OUT_NWA): $(BUILD_DIR)/main.o $(BUILD_DIR)/tjpgd.o $(BUILD_DIR)/video_data.o $(BUILD_DIR)/icon.o
	@echo "LD $@"
	$(Q) $(CC) $(CFLAGS) $(LDFLAGS) $^ -o $@

clean:
	rm -rf $(BUILD_DIR)
