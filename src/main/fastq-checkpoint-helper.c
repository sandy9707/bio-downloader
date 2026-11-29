/* Minimal read-only gzip/FASTQ checkpoint worker. Public zlib API only.
 * Build: clang -std=c11 -O2 -Wall -Wextra -Werror this.c -lz -o helper
 * Protocol: candidate ranges are compressed [start,end), NOT proof of corruption.
 * The controller must independently authorize and finish any external patch before
 * sending exactly resume\n. cancel\n (exit 2), EOF, or any other command stops.
 * inputBytes counts bytes consumed by inflate, including replay; rewoundBytes
 * counts backward compressed cursor movement. No source writes, sequence buffers,
 * downloads, hashes, transactions, or source-comparison authorization live here.
 */
#define _FILE_OFFSET_BITS 64
#define _POSIX_C_SOURCE 200809L
#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
#include <zlib.h>

/* Refuse narrow-offset toolchains instead of wrapping checkpoint seeks. */
_Static_assert(sizeof(off_t) >= 8, "checkpoint helper requires 64-bit file offsets");

#define INPUT_STEP 65536u
#define OUTPUT_STEP 4096u
#define RING_CAP 5u
#define MAX_LINE UINT64_C(1048576)
#define MAX_OUTPUT UINT64_C(1099511627776) /* 1 TiB logical AND replay work */
#define MAX_REPAIRS 64u
#define MAX_SAFE UINT64_C(9007199254740991)

typedef struct {
    uint64_t bytes, line, records, length, sequence_length;
    unsigned phase, first, pending_cr;
} Parser;
typedef struct {
    z_stream stream; /* Never assigned, memcpy'd, realloc'd, or moved. */
    Parser parser;
    uint64_t offset;
    int live;
} Checkpoint;
typedef struct {
    z_stream active;
    int active_live, fd, controlled;
    uint64_t next_control;
    Checkpoint ring[RING_CAP];
    unsigned head, count, repairs;
    uint64_t offset, size, input_bytes, rewound_bytes, output_work, max_output;
    Parser parser;
    unsigned char input[INPUT_STEP], output[OUTPUT_STEP];
} Worker;

enum { VALID, STRUCTURE, PROFILE, RESOURCE };

/* Delay CR by one character so exactly one terminal CR is stripped, like JS. */
static int iupac(unsigned c) {
    switch (c) {
        case 'A': case 'C': case 'G': case 'T': case 'R': case 'Y': case 'S':
        case 'W': case 'K': case 'M': case 'B': case 'D': case 'H': case 'V': case 'N':
        case 'a': case 'c': case 'g': case 't': case 'r': case 'y': case 's':
        case 'w': case 'k': case 'm': case 'b': case 'd': case 'h': case 'v': case 'n':
            return 1;
        default: return 0;
    }
}
static int character(Parser *p, unsigned c) {
    if (p->length == 0) p->first = c;
    p->length++;
    if (p->phase == 0 && p->length == 1 && c != '@') return STRUCTURE;
    if (p->phase == 1 && !iupac(c)) return PROFILE;
    if (p->phase == 2 && p->length == 1 && c != '+') return STRUCTURE;
    if (p->phase == 3 && (c < 33 || c > 126 || p->length > p->sequence_length))
        return STRUCTURE;
    return VALID;
}
static int line_end(Parser *p) {
    if (p->phase == 0 && (p->first != '@' || p->length < 2)) return STRUCTURE;
    if (p->phase == 1) {
        if (p->length == 0) return STRUCTURE;
        p->sequence_length = p->length;
    }
    if (p->phase == 2 && (p->length == 0 || p->first != '+')) return STRUCTURE;
    if (p->phase == 3) {
        if (p->length != p->sequence_length) return STRUCTURE;
        p->records++;
    }
    p->line++;
    p->phase = (p->phase + 1) % 4;
    p->length = p->first = p->pending_cr = 0;
    return VALID;
}
static int parse(Parser *p, const unsigned char *data, size_t n) {
    for (size_t i = 0; i < n; i++) {
        unsigned c = data[i];
        if (++p->bytes > MAX_OUTPUT) return RESOURCE;
        if (c == '\n') {
            int result = line_end(p);
            if (result != VALID) return result;
        } else {
            if (p->length + p->pending_cr + 1 > MAX_LINE) return RESOURCE;
            if (p->pending_cr) {
                int result = character(p, '\r');
                p->pending_cr = 0;
                if (result != VALID) return result;
            }
            if (c == '\r') p->pending_cr = 1;
            else {
                int result = character(p, c);
                if (result != VALID) return result;
            }
        }
    }
    return VALID;
}
static int parse_end(Parser *p) {
    if (p->length || p->pending_cr) {
        int result = line_end(p);
        if (result != VALID) return result;
    }
    return p->phase || !p->records ? STRUCTURE : VALID;
}
static void drop_oldest(Worker *w) {
    Checkpoint *cp = &w->ring[w->head];
    if (cp->live) { (void)inflateEnd(&cp->stream); cp->live = 0; }
    w->head = (w->head + 1) % RING_CAP;
    w->count--;
}
static void clear_ring(Worker *w) { while (w->count) drop_oldest(w); }
static int save(Worker *w) {
    /* At member boundaries avail_in may be nonzero; it is deliberately not
     * checkpoint-owned. Restore seeks to offset and re-reads those bytes. */
    if (w->count && w->ring[(w->head + w->count - 1) % RING_CAP].offset == w->offset)
        return 1;
    if (w->count == RING_CAP) drop_oldest(w);
    Checkpoint *cp = &w->ring[(w->head + w->count) % RING_CAP];
    memset(&cp->stream, 0, sizeof(cp->stream)); /* No live state in this slot. */
    if (inflateCopy(&cp->stream, &w->active) != Z_OK) return 0;
    cp->live = 1;
    cp->parser = w->parser;
    cp->offset = w->offset;
    cp->stream.next_in = Z_NULL; cp->stream.avail_in = 0;
    cp->stream.next_out = Z_NULL; cp->stream.avail_out = 0;
    w->count++;
    return 1;
}
static int fatal(const char *code) {
    printf("{\"type\":\"fatal\",\"code\":\"%s\"}\n", code);
    (void)fflush(stdout);
    return 1;
}
static int same_size(Worker *w) {
    struct stat st;
    return fstat(w->fd, &st) == 0 && st.st_size >= 0 && (uint64_t)st.st_size == w->size;
}
/* 0 restored, 1 fatal, 2 cancelled. Never restore the mutated active decoder. */
static int candidate(Worker *w, int reason) {
    if (!w->count || w->repairs >= MAX_REPAIRS) return fatal("REPAIR_LIMIT");
    Checkpoint *cp = &w->ring[w->head];
    if (cp->offset >= w->offset) return fatal("NO_REPLAY_RANGE");
    printf("{\"type\":\"candidate\",\"start\":%" PRIu64 ",\"end\":%" PRIu64
           ",\"checkpoint\":%" PRIu64 ",\"inputBytes\":%" PRIu64 ",\"records\":%" PRIu64
           ",\"outputBytes\":%" PRIu64 ",\"code\":\"%s\"}\n", cp->offset, w->offset, cp->offset,
           w->input_bytes, w->parser.records, w->output_work,
           reason == PROFILE ? "FASTQ_PROFILE_UNSUPPORTED" : "FASTQ_STRUCTURE_INVALID");
    if (fflush(stdout) != 0) return 1;
    /* Read a bounded command, byte-for-byte: no whitespace/CRLF aliases. */
    char command[8];
    size_t n = 0;
    int c;
    while (n < sizeof(command) && (c = getchar()) != EOF) {
        command[n++] = (char)c;
        if (c == '\n') break;
    }
    if (n == 7 && memcmp(command, "cancel\n", 7) == 0) {
        puts("{\"type\":\"cancelled\"}"); (void)fflush(stdout); return 2;
    }
    if (n != 7 || memcmp(command, "resume\n", 7) != 0) return fatal("INVALID_COMMAND");
    if (!same_size(w)) return fatal("SOURCE_SIZE_CHANGED");
    w->repairs++;
    w->rewound_bytes += w->offset - cp->offset;
    if (inflateEnd(&w->active) != Z_OK) return fatal("ZLIB_END");
    w->active_live = 0;
    memset(&w->active, 0, sizeof(w->active));
    if (inflateCopy(&w->active, &cp->stream) != Z_OK) return fatal("ZLIB_COPY");
    w->active_live = 1;
    w->offset = cp->offset;
    w->parser = cp->parser;
    w->active.next_in = Z_NULL; w->active.avail_in = 0;
    w->active.next_out = Z_NULL; w->active.avail_out = 0;
    clear_ring(w); /* All future checkpoints may contain externally patched data. */
    if (lseek(w->fd, (off_t)w->offset, SEEK_SET) != (off_t)w->offset)
        return fatal("SOURCE_SEEK");
    return save(w) ? 0 : fatal("ZLIB_COPY");
}
/* Read no further than the next global 64KiB boundary. */
static int refill(Worker *w) {
    if (w->active.avail_in) return 1;
    size_t capacity = INPUT_STEP - (size_t)(w->offset % INPUT_STEP);
    ssize_t n;
    do { n = read(w->fd, w->input, capacity); } while (n < 0 && errno == EINTR);
    if (n < 0) return -1;
    w->active.next_in = w->input;
    w->active.avail_in = (uInt)n;
    return n != 0;
}
static int control_tick(Worker *w) {
    if (!w->controlled || w->output_work < w->next_control) return 0;
    printf("{\"type\":\"progress\",\"inputBytes\":%" PRIu64 ",\"outputBytes\":%" PRIu64 "}\n", w->input_bytes, w->output_work);
    if (fflush(stdout) != 0) return 1;
    char command[8];
    if (!fgets(command, sizeof(command), stdin)) return fatal("INVALID_COMMAND");
    if (strcmp(command, "cancel\n") == 0) { puts("{\"type\":\"cancelled\"}"); (void)fflush(stdout); return 2; }
    if (strcmp(command, "next\n") != 0) return fatal("INVALID_COMMAND");
    if (!same_size(w)) return fatal("SOURCE_SIZE_CHANGED");
    w->next_control = w->output_work + UINT64_C(1048576);
    return 0;
}
static int run(Worker *w) {
    if (!save(w)) return fatal("ZLIB_COPY");
    int ended = 0;
    for (;;) {
        int control = control_tick(w);
        if (control) return control;
        int have = refill(w);
        if (have < 0) return fatal("SOURCE_READ");
        if (ended) {
            if (!have) {
                int result = parse_end(&w->parser);
                if (result != VALID) {
                    int action = candidate(w, result);
                    if (action) return action;
                    ended = 0; continue;
                }
                if (!same_size(w)) return fatal("SOURCE_SIZE_CHANGED");
                printf("{\"type\":\"complete\",\"inputBytes\":%" PRIu64
                       ",\"rewoundBytes\":%" PRIu64 ",\"records\":%" PRIu64 ",\"outputBytes\":%" PRIu64 "}\n",
                       w->input_bytes, w->rewound_bytes, w->parser.records, w->output_work);
                return fflush(stdout) == 0 ? 0 : 1;
            }
            /* Preserve the remaining bytes across reset; total_in/out reset but
             * our absolute cursor and parser do not. A snapshot of this fresh
             * member decoder is essential even inside the current input block. */
            Bytef *next = w->active.next_in;
            uInt available = w->active.avail_in;
            if (inflateReset2(&w->active, 31) != Z_OK) return fatal("ZLIB_RESET");
            w->active.next_in = next; w->active.avail_in = available;
            if (!save(w)) return fatal("ZLIB_COPY");
            ended = 0;
        }
        /* At most one byte beyond the budget is decoded to distinguish an
         * exact-sized stream/trailer from additional output. Never parse it or
         * call inflate again after detecting that byte. */
        uint64_t remaining = w->max_output - w->output_work;
        uInt capacity = remaining < OUTPUT_STEP ? (uInt)(remaining + 1) : OUTPUT_STEP;
        w->active.next_out = w->output; w->active.avail_out = capacity;
        uInt before = w->active.avail_in;
        int status = inflate(&w->active, Z_NO_FLUSH);
        uint64_t consumed = before - w->active.avail_in;
        size_t produced = capacity - w->active.avail_out;
        /* Count actual inflate work even on a parse error and across restores.
         * Each call produces at most OUTPUT_STEP, with max_output <= 1 TiB. */
        w->offset += consumed;
        if (consumed > MAX_SAFE - w->input_bytes) return fatal("FASTQ_RESOURCE_LIMIT");
        w->input_bytes += consumed;
        w->output_work += produced;
        if (w->output_work > w->max_output)
            return fatal("FASTQ_RESOURCE_LIMIT");
        int result = parse(&w->parser, w->output, produced);
        if (result == RESOURCE) return fatal("FASTQ_RESOURCE_LIMIT");
        if (result != VALID) {
            int action = candidate(w, result);
            if (action) return action;
            ended = 0; continue;
        }
        /* CRC/ISIZE errors with otherwise valid structure never manufacture a
         * candidate. Deflate/header/truncation errors are likewise fatal. */
        if (status != Z_OK && status != Z_STREAM_END && status != Z_BUF_ERROR)
            return fatal("GZIP_INVALID");
        if (status == Z_STREAM_END) { ended = 1; continue; }
        if (!consumed && !produced) {
            if (!have) return fatal("GZIP_TRUNCATED");
            return fatal("GZIP_STALLED");
        }
        if (!w->active.avail_in && w->active.avail_out != 0 &&
            w->offset % INPUT_STEP == 0 && !save(w)) return fatal("ZLIB_COPY");
    }
}
/* Decimal digits only; checked before multiply/add, without strtoull aliases. */
static int output_limit(const char *text, uint64_t *result) {
    uint64_t value = 0;
    if (!*text) return 0;
    for (; *text; text++) {
        if (*text < '0' || *text > '9') return 0;
        unsigned digit = (unsigned)(*text - '0');
        if (value > (MAX_OUTPUT - digit) / 10) return 0;
        value = value * 10 + digit;
    }
    if (!value) return 0;
    *result = value;
    return 1;
}
int main(int argc, char **argv) {
    if (argc < 2) return fatal("USAGE_FILENAME");
    uint64_t max_output = MAX_OUTPUT;
    int controlled = 0, supplied_limit = 0;
    for (int i = 2; i < argc; i++) {
        if (strcmp(argv[i], "--controlled") == 0 && !controlled) controlled = 1;
        else if (strncmp(argv[i], "--max-output=", 13) == 0 && !supplied_limit) {
            if (!output_limit(argv[i] + 13, &max_output)) return fatal("USAGE_MAX_OUTPUT");
            supplied_limit = 1;
        } else return fatal("USAGE_MAX_OUTPUT");
    }
    Worker *w = calloc(1, sizeof(*w));
    if (!w) return fatal("ALLOCATION");
    w->controlled = controlled;
    w->max_output = max_output;
    w->fd = open(argv[1], O_RDONLY);
    struct stat st;
    if (w->fd < 0 || fstat(w->fd, &st) != 0 || !S_ISREG(st.st_mode) ||
        st.st_size < 0 || (uint64_t)st.st_size > MAX_SAFE) {
        if (w->fd >= 0) (void)close(w->fd);
        free(w); return fatal("SOURCE_OPEN");
    }
    w->size = (uint64_t)st.st_size;
    if (inflateInit2(&w->active, 31) != Z_OK) {
        (void)close(w->fd); free(w); return fatal("ZLIB_INIT");
    }
    w->active_live = 1;
    int result = run(w);
    clear_ring(w);
    if (w->active_live) (void)inflateEnd(&w->active);
    (void)close(w->fd);
    free(w);
    return result;
}
