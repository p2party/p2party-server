#include "demos_ledger_state.h"
#include <node_api.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

// The CLI accepts up to 65,536 claims. Both paths call the same sparse tree.
enum { RECORD = 1 + DEMOS_STATE_BYTES, MAX_CLAIMS = 65536 };
typedef struct {
  demos_state *tree;
  size_t count;
  bool busy;
} state_handle;
typedef struct {
  state_handle *handle;
  napi_ref owner;
  napi_async_work work;
  napi_deferred result;
  size_t length;
  bool ok;
  uint8_t root[DEMOS_STATE_BYTES];
  uint8_t records[];
} append_job;

static const napi_type_tag state_tag = {UINT64_C(0x134497e8d8a1da01),
                                        UINT64_C(0xb3965cb0f82041c8)};
static void finalize_state(napi_env env, void *data, void *hint) {
  (void)env;
  (void)hint;
  state_handle *s = data;
  demos_state_free(s->tree);
  free(s);
}

static void apply_claims(napi_env env, void *data) {
  (void)env;
  append_job *job = data;
  for (size_t i = 0; i < job->length; i += RECORD)
    if (!demos_state_insert(job->handle->tree,
                            (enum demos_state_kind)job->records[i],
                            job->records + i + 1))
      return;
  job->ok = demos_state_root(job->handle->tree, job->root) == 1;
}

static void finish_append(napi_env env, napi_status status, void *data) {
  append_job *job = data;
  state_handle *s = job->handle;
  napi_value result;
  if (status == napi_ok && job->ok &&
      napi_create_buffer_copy(env, sizeof(job->root), job->root, NULL,
                              &result) == napi_ok) {
    s->count += job->length / RECORD;
    napi_resolve_deferred(env, job->result, result);
  } else {
    // Insertion may have stopped halfway. This handle can never serve a root.
    demos_state_free(s->tree);
    s->tree = NULL;
    napi_value message;
    napi_create_string_utf8(env, "Native state update failed", NAPI_AUTO_LENGTH,
                            &message);
    napi_create_error(env, NULL, message, &result);
    napi_reject_deferred(env, job->result, result);
  }
  s->busy = false;
  napi_delete_reference(env, job->owner);
  napi_delete_async_work(env, job->work);
  free(job);
}

static napi_value append(napi_env env, napi_callback_info info) {
  size_t argc = 1, length;
  napi_value self, arg, promise, label;
  bool tagged = false, buffer = false;
  state_handle *s = NULL;
  void *bytes;
  if (napi_get_cb_info(env, info, &argc, &arg, &self, NULL) != napi_ok ||
      argc != 1 ||
      napi_check_object_type_tag(env, self, &state_tag, &tagged) != napi_ok ||
      !tagged || napi_unwrap(env, self, (void **)&s) != napi_ok || !s ||
      !s->tree || s->busy || napi_is_buffer(env, arg, &buffer) != napi_ok ||
      !buffer || napi_get_buffer_info(env, arg, &bytes, &length) != napi_ok ||
      length % RECORD || length / RECORD > MAX_CLAIMS - s->count) {
    napi_throw_error(env, NULL, "Invalid or busy native state");
    return NULL;
  }
  append_job *job = calloc(1, sizeof(*job) + length);
  if (!job)
    goto error;
  job->handle = s;
  job->length = length;
  if (length)
    memcpy(job->records, bytes, length);
  if (napi_create_reference(env, self, 1, &job->owner) != napi_ok ||
      napi_create_promise(env, &job->result, &promise) != napi_ok ||
      napi_create_string_utf8(env, "libdemos.state", NAPI_AUTO_LENGTH,
                              &label) != napi_ok ||
      napi_create_async_work(env, NULL, label, apply_claims, finish_append, job,
                             &job->work) != napi_ok ||
      napi_queue_async_work(env, job->work) != napi_ok) {
    if (job->work)
      napi_delete_async_work(env, job->work);
    if (job->owner)
      napi_delete_reference(env, job->owner);
    free(job);
    goto error;
  }
  s->busy = true;
  return promise;
error:
  napi_throw_error(env, NULL, "Could not queue native state update");
  return NULL;
}

static bool digest_arg(napi_env env, napi_value arg, void **bytes) {
  bool buffer = false;
  size_t length = 0;
  return napi_is_buffer(env, arg, &buffer) == napi_ok && buffer &&
         napi_get_buffer_info(env, arg, bytes, &length) == napi_ok &&
         length == DEMOS_STATE_BYTES;
}

// The owner thread can read a completed tree while no worker is mutating it.
// Check the complete checkpoint digest before serving any membership or
// absence.
static napi_value prove_at(napi_env env, napi_callback_info info) {
  size_t argc = 3, size = 0;
  napi_value self, args[3], result;
  bool tagged = false;
  state_handle *s = NULL;
  void *expected, *id;
  double kind;
  if (napi_get_cb_info(env, info, &argc, args, &self, NULL) != napi_ok ||
      argc != 3 ||
      napi_check_object_type_tag(env, self, &state_tag, &tagged) != napi_ok ||
      !tagged || napi_unwrap(env, self, (void **)&s) != napi_ok || !s ||
      !digest_arg(env, args[0], &expected) || !digest_arg(env, args[2], &id) ||
      napi_get_value_double(env, args[1], &kind) != napi_ok ||
      (kind != DEMOS_STATE_SPENT && kind != DEMOS_STATE_MOVE &&
       kind != DEMOS_STATE_OWNER)) {
    napi_throw_error(env, NULL, "Invalid native state proof request");
    return NULL;
  }
  uint8_t root[DEMOS_STATE_BYTES], proof[DEMOS_STATE_MAX_PROOF];
  if (s->busy || !s->tree || !demos_state_root(s->tree, root) ||
      memcmp(root, expected, sizeof(root)) != 0) {
    napi_get_null(env, &result);
    return result;
  }
  if (!demos_state_prove(s->tree, (enum demos_state_kind)kind, id, proof,
                         sizeof(proof), &size) ||
      napi_create_buffer_copy(env, size, proof, NULL, &result) != napi_ok) {
    napi_throw_error(env, NULL, "Native state proof failed");
    return NULL;
  }
  return result;
}

napi_value ordering_create_state(napi_env env, napi_callback_info info) {
  (void)info;
  napi_value object;
  const napi_property_descriptor methods[] = {
      {.utf8name = "append", .method = append, .attributes = napi_default},
      {.utf8name = "proveAt", .method = prove_at, .attributes = napi_default},
  };
  state_handle *s = calloc(1, sizeof(*s));
  if (!s || !(s->tree = demos_state_new()) ||
      napi_create_object(env, &object) != napi_ok ||
      napi_type_tag_object(env, object, &state_tag) != napi_ok ||
      napi_define_properties(env, object, 2, methods) != napi_ok ||
      napi_wrap(env, object, s, finalize_state, NULL, NULL) != napi_ok) {
    if (s)
      finalize_state(env, s, NULL);
    napi_throw_error(env, NULL, "Could not create native state");
    return NULL;
  }
  return object;
}
