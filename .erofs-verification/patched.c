// SPDX-License-Identifier: GPL-2.0-only
// Copyright (C) 2019 HUAWEI, Inc.
// Copyright (C) 2024 Alibaba Cloud
// Extracted from Linux fs/erofs/decompressor.c at 7595a62d.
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

static int z_erofs_oneshot_prepare_dstpages(struct z_erofs_decompress_req *rq,
					    struct page **pagepool)
{
	void *kaddr = NULL;
	unsigned int i;

	for (i = 0; i < rq->outpages; ++i) {
		struct page *page, *victim;

		page = rq->out[i];
		if (page) {
			if (!PageHighMem(page)) {
				if (!i) {
					kaddr = page_address(page);
					continue;
				}
				if (kaddr &&
				    kaddr + PAGE_SIZE == page_address(page)) {
					kaddr += PAGE_SIZE;
					continue;
				}
			}
		} else {
			victim = __erofs_allocpage(pagepool, rq->gfp, true);
			if (!victim)
				return -ENOMEM;
			set_page_private(victim, Z_EROFS_SHORTLIVED_PAGE);
			rq->out[i] = victim;
		}
		kaddr = NULL;
	}
	return kaddr ? 1 : 0;
}

static void *z_erofs_lz4_handle_overlap(const struct z_erofs_decompress_req *rq,
			void *inpage, void *out, unsigned int *inputmargin,
			int *maptype, bool may_inplace)
{
	unsigned int oend, omargin, cnt, i;
	struct page **in;
	void *src;

	/*
	 * If in-place I/O isn't used, for example, the bounce compressed cache
	 * can hold data for incomplete read requests. Just map the compressed
	 * buffer as well and decompress directly.
	 */
	if (!rq->inplace_io) {
		if (rq->inpages <= 1) {
			*maptype = 0;
			return inpage;
		}
		if (!IS_ENABLED(CONFIG_VMALLOC_FLAT)) {
			kunmap_local(inpage);
			src = erofs_vm_map_ram(rq->in, rq->inpages);
			if (!src)
				return ERR_PTR(-ENOMEM);
			*maptype = 1;
			return src;
		}
	}
	/*
	 * Then, deal with in-place I/Os. The reasons why in-place I/O is useful
	 * are: (1) It minimizes memory footprint during the I/O submission,
	 * which is useful for slow storage (including network devices and
	 * low-end HDDs/eMMCs) but with a lot inflight I/Os; (2) If in-place
	 * decompression can also be applied, it will reuse the unique buffer so
	 * that no extra CPU D-cache is polluted with temporary compressed data
	 * for extreme performance.
	 */
	oend = rq->pageofs_out + rq->outputsize;
	omargin = PAGE_ALIGN(oend) - oend;
	if (rq->inplace_io && !rq->partial_decoding && may_inplace &&
	    omargin >= LZ4_DECOMPRESS_INPLACE_MARGIN(rq->inputsize)) {
		for (i = 0; i < rq->inpages; ++i)
			if (rq->out[rq->outpages - rq->inpages + i] !=
			    rq->in[i])
				break;
		if (i >= rq->inpages) {
			kunmap_local(inpage);
			*maptype = 3;
			return out + ((rq->outpages - rq->inpages) << PAGE_SHIFT);
		}
	}
	/*
	 * Copy compressed data that may overlap the output, or whose pages a
	 * flat vmalloc kernel cannot join, to a per-CPU buffer.
	 */
	src = z_erofs_get_gbuf(rq->inpages);
	if (!src) {
		DBG_BUGON(1);
		kunmap_local(inpage);
		return ERR_PTR(-EFAULT);
	}

	for (i = 0, in = rq->in; i < rq->inputsize; i += cnt, ++in) {
		cnt = min_t(u32, rq->inputsize - i, PAGE_SIZE - *inputmargin);
		if (!inpage)
			inpage = kmap_local_page(*in);
		memcpy(src + i, inpage + *inputmargin, cnt);
		kunmap_local(inpage);
		inpage = NULL;
		*inputmargin = 0;
	}
	*maptype = 2;
	return src;
}

static const char *__z_erofs_lz4_decompress(struct z_erofs_decompress_req *rq,
					    u8 *dst, bool bounced)
{
	bool may_inplace = false;
	unsigned int inputmargin;
	u8 *out, *headpage, *src;
	const char *reason;
	int ret, maptype;

	headpage = kmap_local_page(*rq->in);
	reason = z_erofs_fixup_insize(rq, headpage + rq->pageofs_in,
			min_t(unsigned int, rq->inputsize,
			      rq->sb->s_blocksize - rq->pageofs_in));
	if (reason) {
		kunmap_local(headpage);
		return reason;
	}
	may_inplace = !bounced && !((rq->pageofs_in + rq->inputsize) &
			(rq->sb->s_blocksize - 1));

	inputmargin = rq->pageofs_in;
	src = z_erofs_lz4_handle_overlap(rq, headpage, dst, &inputmargin,
					 &maptype, may_inplace);
	if (IS_ERR(src))
		return ERR_CAST(src);

	out = dst + rq->pageofs_out;
	if (rq->partial_decoding)
		ret = LZ4_decompress_safe_partial(src + inputmargin, out,
				rq->inputsize, rq->outputsize, rq->outputsize);
	else
		ret = LZ4_decompress_safe(src + inputmargin, out,
					  rq->inputsize, rq->outputsize);
	if (ret == rq->outputsize)
		reason = NULL;
	else if (ret < 0)
		reason = "corrupted compressed data";
	else
		reason = "unexpected end of stream";

	if (!maptype) {
		kunmap_local(headpage);
	} else if (maptype == 1) {
		vm_unmap_ram(src, rq->inpages);
	} else if (maptype == 2) {
		z_erofs_put_gbuf(src);
	} else if (maptype != 3) {
		DBG_BUGON(1);
		return ERR_PTR(-EFAULT);
	}
	return reason;
}

static const char *z_erofs_lz4_decompress(struct z_erofs_decompress_req *rq,
					  struct page **pagepool)
{
	unsigned int dst_maptype;
	const char *reason;
	void *dst;
	int ret;

	/* one optimized fast path only for non bigpcluster cases yet */
	if (rq->inpages == 1 && rq->outpages == 1 && !rq->inplace_io) {
		DBG_BUGON(!*rq->out);
		dst = kmap_local_page(*rq->out);
		dst_maptype = 0;
	} else {
		/* general decoding path which can be used for all cases */
		ret = z_erofs_oneshot_prepare_dstpages(rq, pagepool);
		if (ret < 0)
			return ERR_PTR(ret);
		if (ret > 0) {
			dst = page_address(*rq->out);
			dst_maptype = 1;
		} else if (IS_ENABLED(CONFIG_VMALLOC_FLAT)) {
			/* LZ4 needs a linear output window, even on flat kernels. */
			dst = kmalloc(rq->pageofs_out + rq->outputsize, rq->gfp);
			if (!dst)
				return ERR_PTR(-ENOMEM);
			dst_maptype = 3;
		} else {
			dst = erofs_vm_map_ram(rq->out, rq->outpages);
			if (!dst)
				return ERR_PTR(-ENOMEM);
			dst_maptype = 2;
		}
	}
	reason = __z_erofs_lz4_decompress(rq, dst, dst_maptype == 3);
	if (dst_maptype == 3) {
		unsigned int i, pos = rq->pageofs_out, off = pos;
		unsigned int left = reason ? 0 : rq->outputsize;

		for (i = 0; left; ++i) {
			unsigned int len = min_t(unsigned int, left, PAGE_SIZE - off);

			memcpy_to_page(rq->out[i], off, dst + pos, len);
			pos += len;
			left -= len;
			off = 0;
		}
		kfree(dst);
	} else if (!dst_maptype)
		kunmap_local(dst);
	else if (dst_maptype == 2)
		vm_unmap_ram(dst, rq->outpages);
	return reason;
}


int main(int argc, char **argv) {
  assert(argc == 2);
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
      assert(out[0]->bytes[0] == 0x44);
      assert(out[2]->bytes[17] == byte_after_output);
    }
  }
  assert(attempted_mappings == (baseline ? 2U : 0U));
  puts(baseline ? "Original LZ4 functions fail both non-contiguous cases with ENOMEM" :
      "Patched LZ4 functions decode both non-contiguous cases through real liblz4");
}
