import assert from "node:assert/strict";
import test from "node:test";
import { AUTH_RETRY_LIMIT, authRetriesAfter, isAuthError } from "./auth.ts";

const INVALID_TOKEN =
  '401 {"error":"invalid_token","error_description":"Missing or invalid access token","request_id":"5032994"}';
const UNAUTHORIZED = "401 Unauthorized";
const DENIED = '403 {"success":false,"error":{"message":"Access denied by policy"}}';
const OVERLOADED = '529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}';

test("both 401 shapes from the logs are auth errors", () => {
  assert.equal(isAuthError(INVALID_TOKEN), true);
  assert.equal(isAuthError(UNAUTHORIZED), true);
});

test("a 401 behind a provider prefix or a bare colon is an auth error", () => {
  assert.equal(isAuthError('OpenAI API error (401): {"error":{"message":"Invalid token"}}'), true);
  assert.equal(isAuthError('401: {"error":"invalid_token"}'), true);
});

test("a policy denial stays non-retryable", () => {
  assert.equal(isAuthError(DENIED), false);
  assert.equal(authRetriesAfter(DENIED, 0), 0);
});

test("a 401 outside the status position is not an auth error", () => {
  assert.equal(isAuthError("503 Service unavailable (request id req_401f3c)"), false);
  assert.equal(isAuthError('400 {"error":"prompt is too long: 4012 tokens > 4000 maximum"}'), false);
  assert.equal(isAuthError("4010 Unknown"), false);
  assert.equal(isAuthError("npm error 401 Unauthorized"), false);
  assert.equal(isAuthError("Request timed out."), false);
});

test("three auth retries in a row are allowed and the fourth ends the chain", () => {
  let count = 0;
  for (let n = 1; n <= AUTH_RETRY_LIMIT; n++) {
    count = authRetriesAfter(UNAUTHORIZED, count)!;
    assert.equal(count, n);
  }
  assert.equal(AUTH_RETRY_LIMIT, 3);
  assert.equal(authRetriesAfter(INVALID_TOKEN, count), undefined);
});

test("other transient errors between auth errors do not reset the count", () => {
  assert.equal(authRetriesAfter(OVERLOADED, 2), 2);
  assert.equal(authRetriesAfter(UNAUTHORIZED, 2), 3);
  assert.equal(authRetriesAfter(UNAUTHORIZED, 3), undefined);
});

test("bare JSON 401 shapes from @google/genai are auth errors", () => {
  assert.equal(
    isAuthError(
      '{"error":"invalid_token","error_description":"Missing or invalid access token","resource_metadata":"https://example.com/.well-known/oauth-protected-resource"}',
    ),
    true,
  );
  assert.equal(isAuthError('  {"error":"invalid_token"}\n'), true);
  assert.equal(
    isAuthError(
      '{"error":{"message":"401 <html><head><title>401 Unauthorized</title></head><body>Unauthorized</body></html>","code":401,"status":""}}',
    ),
    true,
  );
  assert.equal(
    isAuthError('{"error":{"message":"401 Unauthorized","code":401,"status":"Unauthorized"}}'),
    true,
  );
  assert.equal(
    isAuthError(
      '{"error":{"code":401,"message":"Request had invalid authentication credentials.","status":"UNAUTHENTICATED"}}',
    ),
    true,
  );
});

test("non-401 JSON errors from Google and OAuth are not auth errors", () => {
  assert.equal(
    isAuthError('{"error":{"code":400,"message":"API key not valid. Please pass a valid API key.","status":"INVALID_ARGUMENT"}}'),
    false,
  );
  assert.equal(
    isAuthError(
      '{"error":{"code":400,"message":"The input token count (1196265) exceeds the maximum number of tokens allowed (1048575)","status":"INVALID_ARGUMENT"}}',
    ),
    false,
  );
  assert.equal(
    isAuthError('{"error":{"code":403,"message":"The caller does not have permission","status":"PERMISSION_DENIED"}}'),
    false,
  );
  assert.equal(
    isAuthError('{"error":{"code":429,"message":"Resource has been exhausted.","status":"RESOURCE_EXHAUSTED"}}'),
    false,
  );
  assert.equal(
    isAuthError('{"error":{"code":500,"message":"Internal error encountered.","status":"INTERNAL"}}'),
    false,
  );
  assert.equal(
    isAuthError('{"error":{"code":503,"message":"The model is overloaded.","status":"UNAVAILABLE"}}'),
    false,
  );
  assert.equal(isAuthError('{"error":"invalid_request","error_description":"Missing required parameter"}'), false);
  assert.equal(isAuthError('{"error":"insufficient_scope","error_description":"Scope required"}'), false);
  assert.equal(isAuthError('{"error":"access_denied"}'), false);
});

test("auth-looking strings in logs, wrong fields, or malformed JSON are not auth errors", () => {
  assert.equal(
    isAuthError(
      '{"error":{"code":400,"message":"prompt quoted {\\"error\\":\\"invalid_token\\"} and \\"code\\":401","status":"INVALID_ARGUMENT"}}',
    ),
    false,
  );
  assert.equal(
    isAuthError(
      '{"error":{"code":500,"message":"upstream log: \\"code\\":401 \\"status\\":\\"UNAUTHENTICATED\\"","status":"INTERNAL"}}',
    ),
    false,
  );
  assert.equal(
    isAuthError('{"error":{"code":403,"message":"401 Unauthorized","status":"PERMISSION_DENIED"}}'),
    false,
  );
  assert.equal(isAuthError('400 {"error":"invalid_token"}'), false);
  assert.equal(isAuthError('500 {"error":{"code":401,"status":"UNAUTHENTICATED"}}'), false);
  assert.equal(isAuthError('{"error":{"code":"401","message":"Unauthorized"}}'), false);
  assert.equal(isAuthError('{"error":401}'), false);
  assert.equal(isAuthError('{"error":null}'), false);
  assert.equal(isAuthError('{"error":["invalid_token"]}'), false);
  assert.equal(isAuthError('{"error":{"code":400,"status":"UNAUTHENTICATED"}}'), false);
  assert.equal(isAuthError('{"error":{"status":"UNAUTHENTICATED"}}'), false);
  assert.equal(isAuthError('{"message":"Unauthorized","code":401}'), false);
  assert.equal(isAuthError('{"error":"invalid_token"'), false);
  assert.equal(isAuthError('log: {"error":"invalid_token"}'), false);
  assert.equal(isAuthError(""), false);
  assert.equal(isAuthError("{}"), false);
  assert.equal(isAuthError("[]"), false);
});

test("JSON 401 shapes share the three-attempt auth cap and ignore Google transient errors in between", () => {
  const oauth = '{"error":"invalid_token","error_description":"Missing or invalid access token"}';
  const wrappedHtml =
    '{"error":{"message":"401 <html><head><title>401 Unauthorized</title></head><body>Unauthorized</body></html>","code":401,"status":""}}';
  const google = '{"error":{"code":401,"message":"Request had invalid authentication credentials.","status":"UNAUTHENTICATED"}}';
  let count = authRetriesAfter(oauth, 0)!;
  assert.equal(count, 1);
  count = authRetriesAfter(wrappedHtml, count)!;
  assert.equal(count, 2);
  count = authRetriesAfter(google, count)!;
  assert.equal(count, 3);
  assert.equal(authRetriesAfter(google, count), undefined);
  assert.equal(
    authRetriesAfter('{"error":{"code":503,"message":"Overloaded","status":"UNAVAILABLE"}}', 2),
    2,
  );
  assert.equal(
    authRetriesAfter('{"error":{"code":429,"message":"Resource has been exhausted.","status":"RESOURCE_EXHAUSTED"}}', 2),
    2,
  );
  assert.equal(
    authRetriesAfter('{"error":{"code":403,"message":"Permission denied","status":"PERMISSION_DENIED"}}', 2),
    2,
  );
});
