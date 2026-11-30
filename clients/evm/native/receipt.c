#include "demos_ledger_log.h"
#include <string.h>

/* Public checkpoint root, move ID and leaf-to-root siblings. No secret or
   session state is stored in this synchronous, per-isolate scratch buffer. */
static uint8_t input[2 + DEMOS_LOG_MAX_PROOF_NODES][DEMOS_LOG_HASH_BYTES];

uint8_t *receipt_buffer(void) { return input[0]; }

int receipt_verify(uint64_t size, uint64_t index, unsigned count) {
    if (count > DEMOS_LOG_MAX_PROOF_NODES) return 0;
    demos_log_proof proof;
    proof.count = count;
    memcpy(proof.nodes, input[2], count * DEMOS_LOG_HASH_BYTES);
    return demos_log_verify_inclusion(size, index, input[1], input[0], &proof);
}
