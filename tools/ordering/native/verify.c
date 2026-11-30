#include "demos_ledger.h"
#include <node_api.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

/* The same DLV1 input and 193-byte success reply as demos-ledger-verify/1.
   Only the canonical ledger library interprets the signed transaction. */
enum { PREFIX = 183, REPLY = 193 };
typedef struct {
  napi_async_work work;
  napi_deferred result;
  size_t size;
  int status;
  uint8_t reply[REPLY];
  uint8_t data[];
} request;

static uint64_t read64(const uint8_t *p) {
  uint64_t value = 0;
  for (size_t i = 0; i < 8; ++i)
    value = (value << 8) | p[i];
  return value;
}

static void execute(napi_env env, void *data) {
  (void)env;
  request *q = data;
  const uint8_t *p = q->data;
  demos_ledger_policy policy = {.spend_suites = p[36], .receive_suites = p[37]};
  if (memcmp(p, "DLV1", 4) || !policy.spend_suites || !policy.receive_suites ||
      ((policy.spend_suites | policy.receive_suites) &
       ~DEMOS_LEDGER_KNOWN_SUITE_MASK))
    return;
  demos_ledger_unit unit = {.weight = read64(p + 110), .owner.suite = p[118]};
  memcpy(policy.ledger_id, p + 4, 32);
  memcpy(unit.id, p + 46, 64);
  memcpy(unit.owner.commitment, p + 119, 64);
  q->status = demos_ledger_apply_transfer_status(
      &policy, read64(p + 38), &unit, p + PREFIX, q->size - PREFIX, q->reply);
  if (q->status == 1) {
    memcpy(q->reply + 64, unit.id, 64);
    q->reply[128] = unit.owner.suite;
    memcpy(q->reply + 129, unit.owner.commitment, 64);
  }
}

static void complete(napi_env env, napi_status status, void *data) {
  request *q = data;
  napi_value result;
  if (status != napi_ok || q->status < 0 ||
      (q->status == 1 && napi_create_buffer_copy(env, REPLY, q->reply, NULL,
                                                 &result) != napi_ok)) {
    napi_value message;
    napi_create_string_utf8(env, "Native verifier unavailable",
                            NAPI_AUTO_LENGTH, &message);
    napi_create_error(env, NULL, message, &result);
    napi_reject_deferred(env, q->result, result);
  } else {
    if (q->status == 0)
      napi_get_null(env, &result);
    napi_resolve_deferred(env, q->result, result);
  }
  napi_delete_async_work(env, q->work);
  free(q);
}

static napi_value verify(napi_env env, napi_callback_info args) {
  size_t argc = 1, size;
  napi_value arg, promise, label;
  void *data;
  if (napi_get_cb_info(env, args, &argc, &arg, NULL, NULL) != napi_ok ||
      argc != 1 || napi_get_buffer_info(env, arg, &data, &size) != napi_ok ||
      size <= PREFIX ||
      demos_ledger_transfer_size(((uint8_t *)data)[118]) != size - PREFIX) {
    napi_value invalid;
    napi_get_null(env, &invalid);
    return invalid;
  }
  /* The library's suite table bounds the allocation. Copy before returning
     to JS so the caller cannot change signed input under the worker. */
  request *q = calloc(1, sizeof(*q) + size);
  if (!q)
    goto error;
  q->size = size;
  memcpy(q->data, data, size);
  if (napi_create_string_utf8(env, "libdemos.verify", NAPI_AUTO_LENGTH,
                              &label) != napi_ok ||
      napi_create_promise(env, &q->result, &promise) != napi_ok ||
      napi_create_async_work(env, NULL, label, execute, complete, q,
                             &q->work) != napi_ok ||
      napi_queue_async_work(env, q->work) != napi_ok) {
    if (q->work)
      napi_delete_async_work(env, q->work);
    free(q);
    goto error;
  }
  return promise;
error:
  napi_throw_error(env, NULL, "Could not queue native verification");
  return NULL;
}

napi_value ordering_create_state(napi_env env, napi_callback_info info);

NAPI_MODULE_INIT() {
  napi_value fn, factory;
  if (napi_create_function(env, "verify", NAPI_AUTO_LENGTH, verify, NULL,
                           &fn) != napi_ok ||
      napi_create_function(env, "createState", NAPI_AUTO_LENGTH,
                           ordering_create_state, NULL, &factory) != napi_ok ||
      napi_set_named_property(env, fn, "createState", factory) != napi_ok)
    return NULL;
  return fn;
}
