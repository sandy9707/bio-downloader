/* Standalone capability fixture, NOT a production repair helper or FASTQ parser.
 * Build: clang -Wall -Wextra -Werror -O2 <this-file> -lz -o /tmp/<new-dir>/check
 * zlib keeps an internal back-pointer to its z_stream: every live stream here
 * has a fixed heap address. Only pointers move; never memcpy/move a z_stream.
 */
#include <assert.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <zlib.h>

#ifdef NDEBUG
#error "This capability fixture requires assertions enabled"
#endif

#define RAW_SIZE (8u * 1024u * 1024u)
#define INPUT_STEP (64u * 1024u)
#define OUTPUT_STEP 4093u
#define RING_CAPACITY 5u
#define REWIND_LIMIT (1024u * 1024u)

/* Track actual zlib-requested payload bytes, not allocator overhead/RSS. */
typedef struct {
    size_t live, peak, allocations, frees;
} Memory;
typedef union {
    max_align_t alignment;
    struct { size_t bytes; } data;
} Allocation;

static voidpf tracked_alloc(voidpf opaque, uInt count, uInt size) {
    Memory *m = opaque;
    size_t bytes = (size_t)count * size;
    assert(size == 0 || bytes / size == count);
    assert(bytes <= SIZE_MAX - sizeof(Allocation));
    Allocation *a = calloc(1, sizeof(*a) + bytes);
    assert(a != NULL);
    a->data.bytes = bytes;
    m->live += bytes;
    if (m->live > m->peak) m->peak = m->live;
    m->allocations++;
    return a + 1;
}

static void tracked_free(voidpf opaque, voidpf address) {
    Memory *m = opaque;
    if (address != NULL) {
        Allocation *a = (Allocation *)address - 1;
        assert(m->live >= a->data.bytes);
        m->live -= a->data.bytes;
        m->frees++;
        free(a);
    }
}

/* Deliberately only a counting/hash simulation, not a FASTQ parser. */
typedef struct {
    uint64_t bytes, newlines, hash;
} ParserCounter;

static void count_output(ParserCounter *p, const unsigned char *bytes, size_t n) {
    for (size_t i = 0; i < n; i++) {
        p->bytes++;
        if (bytes[i] == '\n') p->newlines++;
        p->hash = (p->hash ^ bytes[i]) * UINT64_C(1099511628211);
    }
}

typedef struct {
    z_stream stream;
    ParserCounter parser;
    size_t input_offset, output_offset, state_bytes;
} Checkpoint;
typedef struct {
    Checkpoint *slots[RING_CAPACITY];
    size_t head, count, peak_count, bytes, peak_bytes, evictions;
} Ring;
typedef struct {
    Memory memory;
    size_t state_bytes, streams_created, streams_ended, consumed, rewound;
    size_t inflate_calls, output_full_calls;
} Test;

static void end_stream(Test *t, z_stream *s) {
    assert(inflateEnd(s) == Z_OK);
    t->streams_ended++;
}

static void evict_oldest(Test *t, Ring *r) {
    assert(r->count != 0);
    Checkpoint *cp = r->slots[r->head];
    size_t before = t->memory.live;
    end_stream(t, &cp->stream);
    assert(before - t->memory.live == cp->state_bytes);
    r->bytes -= cp->state_bytes;
    free(cp);
    r->slots[r->head] = NULL;
    r->head = (r->head + 1) % RING_CAPACITY;
    r->count--;
    r->evictions++;
}

static void check_bounds(const Test *t, const Ring *r) {
    assert(r->count <= RING_CAPACITY);
    assert(r->bytes == r->count * t->state_bytes);
    assert(r->bytes <= RING_CAPACITY * t->state_bytes);
    /* One active decoder plus at most five independent checkpoint states. */
    assert(t->memory.live <= (RING_CAPACITY + 1) * t->state_bytes);
    assert(t->memory.peak <= (RING_CAPACITY + 1) * t->state_bytes);
}

static void save_checkpoint(Test *t, Ring *r, z_stream *active,
                            const ParserCounter *parser) {
    assert(active->avail_in == 0);
    assert(active->total_in % INPUT_STEP == 0);
    if (r->count == RING_CAPACITY) evict_oldest(t, r);
    Checkpoint *cp = calloc(1, sizeof(*cp));
    assert(cp != NULL);
    size_t before = t->memory.live;
    assert(inflateCopy(&cp->stream, active) == Z_OK);
    t->streams_created++;
    cp->state_bytes = t->memory.live - before;
    assert(cp->state_bytes == t->state_bytes);
    cp->parser = *parser;
    cp->input_offset = active->total_in;
    cp->output_offset = active->total_out;
    /* Copied I/O pointers are not a saved input buffer or output ownership. */
    cp->stream.next_in = Z_NULL;
    cp->stream.avail_in = 0;
    cp->stream.next_out = Z_NULL;
    cp->stream.avail_out = 0;
    r->slots[(r->head + r->count) % RING_CAPACITY] = cp;
    r->count++;
    r->bytes += cp->state_bytes;
    if (r->count > r->peak_count) r->peak_count = r->count;
    if (r->bytes > r->peak_bytes) r->peak_bytes = r->bytes;
    check_bounds(t, r);
}

static z_stream *rewind_oldest(Test *t, Ring *r, z_stream *active,
                               ParserCounter *parser, unsigned char *compressed,
                               unsigned char *output, unsigned int event) {
    assert(r->count == RING_CAPACITY);
    Checkpoint *cp = r->slots[r->head];
    size_t old_input = active->total_in, old_output = active->total_out;
    /* Simulate a missing-range wait. No sleeping, sockets, files, or parser
     * progress: the already-consumed prefix and checkpoint remain unchanged. */
    size_t wait_consumed = t->consumed;
    ParserCounter wait_parser = *parser;
    assert(active->avail_in == 0);
    assert(t->consumed == wait_consumed && parser->bytes == wait_parser.bytes);
    assert(old_input > cp->input_offset && old_output > cp->output_offset);
    t->rewound += old_input - cp->input_offset;
    printf("wait/rewind %u: input %zu -> %zu, output %zu -> %zu, retained=%zu\n",
           event, old_input, cp->input_offset, old_output, cp->output_offset, r->count);

    /* End old active BEFORE copying, so even transiently only six states exist. */
    end_stream(t, active);
    free(active);
    z_stream *restored = calloc(1, sizeof(*restored));
    assert(restored != NULL);
    assert(inflateCopy(restored, &cp->stream) == Z_OK);
    t->streams_created++;
    assert(restored->total_in == cp->input_offset);
    assert(restored->total_out == cp->output_offset);
    /* Explicitly rebind both caller-owned I/O pointers in the NEW stream. */
    restored->next_in = compressed + cp->input_offset;
    restored->avail_in = 0;
    restored->next_out = output + cp->output_offset;
    restored->avail_out = 0;
    *parser = cp->parser;
    assert(parser->bytes == restored->total_out);
    /* Poison previously written suffix: replay must overwrite the same offsets. */
    memset(output + cp->output_offset, 0xa5, old_output - cp->output_offset);
    /* Invalidate this timeline's checkpoints, including the independently
     * copied source. No checkpoint state is retained outside the bounded ring. */
    while (r->count != 0) evict_oldest(t, r);
    check_bounds(t, r);
    return restored;
}

static uint32_t little_endian_u32(const unsigned char *p) {
    return (uint32_t)p[0] | ((uint32_t)p[1] << 8) |
           ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}

int main(void) {
    unsigned char *raw = malloc(RAW_SIZE);
    unsigned char *compressed = malloc(RAW_SIZE * 2u);
    unsigned char *output = malloc(RAW_SIZE);
    assert(raw != NULL && compressed != NULL && output != NULL);
    uint32_t random_state = 17;
    for (size_t i = 0; i < RAW_SIZE; i++) {
        random_state = random_state * UINT32_C(1664525) + UINT32_C(1013904223);
        raw[i] = (unsigned char)(random_state >> 24);
    }
    ParserCounter expected = {0, 0, UINT64_C(14695981039346656037)};
    count_output(&expected, raw, RAW_SIZE);
    z_stream *encoder = calloc(1, sizeof(*encoder));
    assert(encoder != NULL);
    /* Input is raw bytes; output is a real gzip wrapper (windowBits=31). */
    assert(deflateInit2(encoder, 1, Z_DEFLATED, 31, 8, Z_DEFAULT_STRATEGY) == Z_OK);
    encoder->next_in = raw;
    encoder->avail_in = RAW_SIZE;
    encoder->next_out = compressed;
    encoder->avail_out = RAW_SIZE * 2u;
    assert(deflate(encoder, Z_FINISH) == Z_STREAM_END);
    size_t compressed_size = encoder->total_out;
    assert(deflateEnd(encoder) == Z_OK);
    free(encoder);
    assert(compressed_size > 6u * 1024u * 1024u);

    Test t = {0};
    Ring ring = {0};
    ParserCounter parser = {0, 0, UINT64_C(14695981039346656037)};
    z_stream *active = calloc(1, sizeof(*active));
    assert(active != NULL);
    active->zalloc = tracked_alloc;
    active->zfree = tracked_free;
    active->opaque = &t.memory;
    assert(inflateInit2(active, 31) == Z_OK);
    t.streams_created++;
    const size_t rewind_at[] = {2u * 1024u * 1024u, 6u * 1024u * 1024u};
    size_t events = 0;
    int status = Z_OK;
    while (status != Z_STREAM_END) {
        size_t offset = active->total_in;
        assert(offset < compressed_size);
        size_t end = (offset / INPUT_STEP + 1) * INPUT_STEP;
        if (end > compressed_size) end = compressed_size;
        active->next_in = compressed + offset;
        active->avail_in = (uInt)(end - offset);
        do {
            size_t out_offset = active->total_out;
            assert(out_offset <= RAW_SIZE);
            size_t capacity = RAW_SIZE - out_offset;
            if (capacity > OUTPUT_STEP) capacity = OUTPUT_STEP;
            unsigned char trailer_sink;
            active->next_out = capacity ? output + out_offset : &trailer_sink;
            active->avail_out = capacity ? (uInt)capacity : 1;
            uInt before_in = active->avail_in, before_out = active->avail_out;
            status = inflate(active, Z_NO_FLUSH);
            t.inflate_calls++;
            size_t consumed = before_in - active->avail_in;
            size_t produced = before_out - active->avail_out;
            t.consumed += consumed;
            assert(capacity != 0 || produced == 0);
            count_output(&parser, output + out_offset, produced);
            assert(parser.bytes == active->total_out);
            assert(status == Z_OK || status == Z_STREAM_END || status == Z_BUF_ERROR);
            if (active->avail_out == 0) t.output_full_calls++;
            if (status == Z_STREAM_END) break;
            if (consumed == 0 && produced == 0) {
                /* A drain probe after exact output fill may have no work. */
                assert(status == Z_BUF_ERROR && active->avail_in == 0);
                break;
            }
        } while (active->avail_in != 0 || active->avail_out == 0);
        assert(active->avail_in == 0 && active->total_in == end);
        if (t.state_bytes == 0) t.state_bytes = t.memory.live;
        check_bounds(&t, &ring);
        if (status != Z_STREAM_END && end % INPUT_STEP == 0) {
            save_checkpoint(&t, &ring, active, &parser);
            if (events < 2 && end >= rewind_at[events]) {
                active = rewind_oldest(&t, &ring, active, &parser,
                                        compressed, output, (unsigned int)events + 1);
                events++;
                status = Z_OK;
            }
        }
    }
    /* Z_STREAM_END from gzip inflate validates its CRC32 and ISIZE trailer. */
    assert(events == 2 && active->total_in == compressed_size);
    assert(active->total_out == RAW_SIZE && memcmp(output, raw, RAW_SIZE) == 0);
    assert(parser.bytes == expected.bytes && parser.newlines == expected.newlines);
    assert(parser.hash == expected.hash);
    uLong raw_crc = crc32(crc32(0L, Z_NULL, 0), raw, RAW_SIZE);
    assert(little_endian_u32(compressed + compressed_size - 8) == (uint32_t)raw_crc);
    assert(little_endian_u32(compressed + compressed_size - 4) == RAW_SIZE);
    assert(t.consumed == compressed_size + t.rewound);
    assert(t.rewound == 8u * INPUT_STEP);
    assert(t.consumed < compressed_size + REWIND_LIMIT);
    assert(ring.peak_count == RING_CAPACITY && t.output_full_calls > 0);
    end_stream(&t, active);
    free(active);
    while (ring.count != 0) evict_oldest(&t, &ring);
    assert(ring.bytes == 0 && t.memory.live == 0);
    assert(t.memory.allocations == t.memory.frees);
    assert(t.streams_created == t.streams_ended);
    printf("ZLIB_CHECKPOINT_RING_OK: zlib=%s raw=%u compressed=%zu consumed=%zu "
           "rewound=%zu (<%u overhead), full memcmp + gzip CRC32=%08lx passed\n",
           zlibVersion(), RAW_SIZE, compressed_size, t.consumed, t.rewound,
           REWIND_LIMIT, (unsigned long)raw_crc);
    printf("ring_peak=%zu/%u checkpoint_state_bytes=%zu ring_peak_zlib_bytes=%zu "
           "total_peak_zlib_bytes=%zu bound=%zu evicted/freed=%zu "
           "inflate_streams_created/ended=%zu/%zu zalloc/free=%zu/%zu "
           "inflate_calls=%zu output_full_calls=%zu live_bytes=%zu\n",
           ring.peak_count, RING_CAPACITY, t.state_bytes, ring.peak_bytes,
           t.memory.peak, (RING_CAPACITY + 1) * t.state_bytes, ring.evictions,
           t.streams_created, t.streams_ended, t.memory.allocations, t.memory.frees,
           t.inflate_calls, t.output_full_calls, t.memory.live);
    free(output);
    free(compressed);
    free(raw);
    return 0;
}
