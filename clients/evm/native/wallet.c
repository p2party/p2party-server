/* Thin wallet ABI over the same libdemos and OpenSSL code as the validator. */
#include "key_ops.h"
#include "move_internal.h"
#include <openssl/core_names.h>
#include <openssl/crypto.h>
#include <openssl/params.h>
#include <openssl/err.h>
#include <stdlib.h>
#include <string.h>

EVP_PKEY *wallet_key(unsigned suite, const unsigned char *value, size_t length, int expanded)
{
    const demos_ledger_suite_info *info = demos_ledger_suite((uint8_t)suite);
    if (suite < 1 || suite > 4 || !info) return NULL;
    if (!expanded) return demos_key_from_seed((uint8_t)suite, value, length);
    if (suite != 1 && suite != 3) return NULL;
    EVP_PKEY *key = NULL;
    EVP_PKEY_CTX *ctx = EVP_PKEY_CTX_new_from_name(NULL, info->algorithm, NULL);
    OSSL_PARAM params[] = {OSSL_PARAM_construct_octet_string(OSSL_PKEY_PARAM_PRIV_KEY, (void *)value, length), OSSL_PARAM_construct_end()};
    if (!ctx || EVP_PKEY_fromdata_init(ctx) != 1 || EVP_PKEY_fromdata(ctx, &key, EVP_PKEY_KEYPAIR, params) != 1) {
        EVP_PKEY_free(key);
        key = NULL;
    }
    EVP_PKEY_CTX_free(ctx);
    EVP_PKEY_CTX *check = key ? EVP_PKEY_CTX_new_from_pkey(NULL, key, NULL) : NULL;
    if (!check || EVP_PKEY_pairwise_check(check) != 1) {
        EVP_PKEY_free(key);
        key = NULL;
    }
    EVP_PKEY_CTX_free(check);
    ERR_clear_error();
    return key;
}

int wallet_export(EVP_PKEY *key, unsigned char *out, size_t size, int secret)
{
    size_t result = 0;
    return key && EVP_PKEY_get_octet_string_param(key,
        secret ? OSSL_PKEY_PARAM_PRIV_KEY : OSSL_PKEY_PARAM_PUB_KEY, out, size, &result) == 1 && result == size;
}

int wallet_sign(EVP_PKEY *key, unsigned suite, const char *context, const unsigned char *digest,
                unsigned char *signature, size_t size)
{
    size_t written = 0;
    return key && demos_sign_digest(key, (uint8_t)suite, context, digest, 1, signature, size, &written)
        && written == size;
}

int wallet_verify(unsigned suite, const unsigned char *pub, size_t pklen, const unsigned char *context,
                  size_t contextlen, const unsigned char *digest, const unsigned char *sig, size_t siglen)
{
    return demos_ledger_verify_context((uint8_t)suite, pub, pklen, context, contextlen, digest, sig, siglen);
}

void wallet_release(void *ptr, size_t len) { OPENSSL_cleanse(ptr, len); free(ptr); }
void wallet_lock(EVP_PKEY *key) { EVP_PKEY_free(key); }

int wallet_hash(const char *tag, const unsigned char *data, size_t len, unsigned char *out)
{
    if (!tag[0]) demos_ledger_sha512(data, len, out);
    else {
        demos_ledger_part part = {data, len};
        demos_ledger_tagged_hash(tag, &part, 1, out);
    }
    return 1;
}

int wallet_keccak(const unsigned char *data, size_t len, unsigned char *out)
{
    size_t written = 0;
    return EVP_Q_digest(NULL, "KECCAK-256", NULL, data, len, out, &written) == 1 && written == 32;
}

/* Zero-copy C decoder. The returned boundary separates body and witness. */
int wallet_payment_body(const unsigned char *wire, size_t length)
{
    demos_ledger_decoded move;
    if (length > 32768 || demos_ledger_decode(wire, length, &move) != 0 ||
        move.kind != DEMOS_LEDGER_KIND_TRANSFER || move.n_inputs != 1 ||
        move.n_outputs != 1 || move.outputs[0].type != DEMOS_LEDGER_OUTPUT_UNIT ||
        move.fee != 0 || move.extra_len != 0) return 0;
    return (int)move.body_len;
}
