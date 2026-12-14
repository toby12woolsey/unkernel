// SPDX-License-Identifier: GPL-2.0-only
// Copyright (C) 2019 HUAWEI, Inc.
// Copyright (C) 2024 Alibaba Cloud
// Host shim for the Linux LZ4 functions extracted in kbuild.sh.
#include <assert.h>
#include <errno.h>
#include <lz4.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef uint8_t u8;
typedef uint32_t u32;
#define CONFIG_VMALLOC_FLAT 1
#define __GFP_NOWARN 0
#define offset_in_page(n) ((n) & (PAGE_SIZE - 1U))
#define min(a, b) min_t(unsigned int, a, b)
#define IS_ENABLED(option) (option)
#define PAGE_SHIFT 12
#define PAGE_SIZE (1U << PAGE_SHIFT)
#define PAGE_ALIGN(n) (((n) + PAGE_SIZE - 1U) & ~(PAGE_SIZE - 1U))
#define min_t(type, a, b) ((type)(a) < (type)(b) ? (type)(a) : (type)(b))
#define ERR_PTR(error) ((void *)(intptr_t)(error))
#define ERR_CAST(pointer) ((const char *)(pointer))
#define IS_ERR(pointer) ((uintptr_t)(pointer) >= (uintptr_t)-4095)
#define DBG_BUGON(value) assert(!(value))
#define Z_EROFS_SHORTLIVED_PAGE 1
#define LZ4_DECOMPRESS_INPLACE_MARGIN(n) ((n) / 256 + 32)

struct page { u8 bytes[PAGE_SIZE]; };
struct super_block { unsigned int s_blocksize; };
struct z_erofs_decompress_req {
  struct page **in, **out;
  struct super_block *sb;
  unsigned int inpages, outpages, inputsize, outputsize;
  unsigned int pageofs_in, pageofs_out, gfp;
  bool partial_decoding, inplace_io;
};

static unsigned int attempted_mappings;
static u8 linear_input[2 * PAGE_SIZE];
static bool PageHighMem(struct page *page) { (void)page; return true; }
static void *page_address(struct page *page) { return page->bytes; }
static void *kmap_local_page(struct page *page) { return page->bytes; }
static void kunmap_local(const void *address) { (void)address; }
static void set_page_private(struct page *page, int value) { (void)page; (void)value; }
static struct page *__erofs_allocpage(struct page **pool, unsigned int gfp, bool movable) {
  (void)pool; (void)gfp; (void)movable; return calloc(1, sizeof(struct page));
}
static void *erofs_vm_map_ram(struct page **pages, unsigned int num) {
  (void)pages; (void)num; attempted_mappings++; return NULL;
}
static void vm_unmap_ram(const void *address, unsigned int num) { (void)address; (void)num; }
static void *z_erofs_get_gbuf(unsigned int pages) { assert(pages <= 2); return linear_input; }
static void z_erofs_put_gbuf(void *address) { assert(address == linear_input); }
static const char *z_erofs_fixup_insize(struct z_erofs_decompress_req *req, const char *head, unsigned int count) {
  (void)req; (void)head; (void)count; return NULL;
}
static void *kmalloc(size_t bytes, unsigned int gfp) { (void)gfp; return malloc(bytes); }
static void kfree(const void *address) { free((void *)address); }
static void memcpy_to_page(struct page *page, unsigned int off, const void *src, size_t bytes) {
  assert(off + bytes <= PAGE_SIZE);
  memcpy(page->bytes + off, src, bytes);
}

#include "decompressor.inc"

int main(int argc, char **argv) {
  assert(argc == 2 && (!strcmp(argv[1], "baseline") || !strcmp(argv[1], "patched")));
  const bool baseline = strcmp(argv[1], "baseline") == 0;
  struct super_block sb = { PAGE_SIZE };
  struct page input[2] = {0}, output[3] = {0};
  struct page *in[2] = { &input[1], &input[0] };
  struct page *out[3] = { &output[2], &output[0], &output[1] };
  u8 source[2 * PAGE_SIZE], encoded[2 * PAGE_SIZE];
  for (unsigned int i = 0; i < sizeof(source); i++) source[i] = (i + i / 149) % 251;
  int len = LZ4_compress_default((const char *)source, (char *)encoded, sizeof(source), sizeof(encoded));
  assert(len > 8 && len <= PAGE_SIZE);

  struct z_erofs_decompress_req rq = {
    .sb = &sb, .in = in, .out = out, .inpages = 2, .outpages = 3,
    .inputsize = (unsigned int)len, .outputsize = sizeof(source),
    .pageofs_in = PAGE_SIZE - 8, .pageofs_out = 17,
  };
  for (unsigned int mode = 0; mode < 2; ++mode) {
    rq.inplace_io = mode == 1;
    in[0] = rq.inplace_io ? out[1] : &input[1];
    in[1] = rq.inplace_io ? out[2] : &input[0];
    for (unsigned int i = 0; i < 3; i++) memset(out[i]->bytes, 0x44, PAGE_SIZE);
    memcpy(in[0]->bytes + rq.pageofs_in, encoded, 8);
    memcpy(in[1]->bytes, encoded + 8, len - 8);
    const u8 byte_after_output = out[2]->bytes[17];
    const char *reason = z_erofs_lz4_decompress(&rq, NULL);
    if (baseline) assert(reason == ERR_PTR(-ENOMEM));
    else {
      assert(reason == NULL);
      for (unsigned int i = 0; i < sizeof(source); i++) {
        unsigned int offset = rq.pageofs_out + i;
        assert(out[offset / PAGE_SIZE]->bytes[offset % PAGE_SIZE] == source[i]);
      }
      for (unsigned int i = 0; i < rq.pageofs_out; ++i) assert(out[0]->bytes[i] == 0x44);
      assert(out[2]->bytes[17] == byte_after_output);
    }
  }
  assert(attempted_mappings == (baseline ? 2U : 0U));
  puts(baseline ? "Original LZ4 functions fail both non-contiguous cases with ENOMEM" :
      "Patched LZ4 functions decode both non-contiguous cases through real liblz4");
}
