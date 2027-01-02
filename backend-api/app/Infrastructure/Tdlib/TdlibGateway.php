<?php

namespace App\Infrastructure\Tdlib;

use App\Contracts\TdlibGateway as TdlibGatewayContract;
use App\Exceptions\ApiException;
use App\Support\Values;
use DateTimeImmutable;
use Illuminate\Http\Client\ConnectionException;
use Illuminate\Http\Client\PendingRequest;
use Illuminate\Http\Client\Response;
use Illuminate\Support\Facades\Http;

final class TdlibGateway implements TdlibGatewayContract
{
    private const DEFAULT_RETRY_AFTER = 5;

    private const MAXIMUM_RETRY_AFTER = 86400;

    private const UPDATES_TIMEOUT = 2.0;

    /** @param array<int, string> $accountIds
     * @return array<string, mixed>
     */
    public function listSnapshots(array $accountIds, string $requestId): array
    {
        return $this->request('GET', '/internal/v1/accounts', [
            'ids' => implode(',', $accountIds),
        ], $requestId);
    }

    /** @return array<string, mixed> */
    public function snapshot(string $accountId, string $requestId): array
    {
        return $this->request('GET', "/internal/v1/accounts/{$accountId}", [], $requestId);
    }

    /** @param array<string, mixed> $command
     * @return array<string, mixed>
     */
    public function provision(string $accountId, array $command, string $requestId): array
    {
        return $this->request('PUT', "/internal/v1/accounts/{$accountId}", $command, $requestId);
    }

    /** @param array<string, mixed> $command
     * @return array<string, mixed>
     */
    public function authorizationAction(string $accountId, array $command, string $requestId): array
    {
        return $this->request('POST', "/internal/v1/accounts/{$accountId}/authorization/actions", $command, $requestId);
    }

    /** @param array<string, mixed> $command
     * @return array<string, mixed>
     */
    public function logout(string $accountId, array $command, string $requestId): array
    {
        return $this->request('POST', "/internal/v1/accounts/{$accountId}/logout", $command, $requestId);
    }

    /** @param array<string, mixed> $command
     * @return array<string, mixed>
     */
    public function updateProxy(string $accountId, array $command, string $requestId): array
    {
        return $this->request('PUT', "/internal/v1/accounts/{$accountId}/proxy", $command, $requestId);
    }

    /** @param array<string, mixed> $proxy
     * @return array<string, mixed>
     */
    public function pingProxy(string $accountId, array $proxy, string $requestId): array
    {
        return $this->request('POST', "/internal/v1/accounts/{$accountId}/proxy/ping", [
            'proxy' => $proxy,
        ], $requestId);
    }

    /** @param array<string, mixed> $command
     * @return array<string, mixed>
     */
    public function remove(string $accountId, array $command, string $requestId): array
    {
        return $this->request('DELETE', "/internal/v1/accounts/{$accountId}", $command, $requestId);
    }

    /** @param array<string, mixed> $query
     * @return array<string, mixed>
     */
    public function chats(string $accountId, array $query, string $requestId): array
    {
        return $this->request('GET', "/internal/v1/accounts/{$accountId}/chats", $query, $requestId);
    }

    /** @param array<string, mixed> $query
     * @return array<string, mixed>
     */
    public function chat(string $accountId, string $chatId, array $query, string $requestId): array
    {
        return $this->request('GET', "/internal/v1/accounts/{$accountId}/chats/{$chatId}", $query, $requestId);
    }

    /** @param array<string, mixed> $query
     * @return array<string, mixed>
     */
    public function messages(string $accountId, string $chatId, array $query, string $requestId): array
    {
        return $this->request('GET', "/internal/v1/accounts/{$accountId}/chats/{$chatId}/messages", $query, $requestId);
    }

    /** @param array<string, mixed> $query
     * @return array<string, mixed>
     */
    public function message(string $accountId, string $chatId, string $messageId, array $query, string $requestId): array
    {
        return $this->request('GET', "/internal/v1/accounts/{$accountId}/chats/{$chatId}/messages/{$messageId}", $query, $requestId);
    }

    /** @param array<string, mixed> $query
     * @return array<string, mixed>
     */
    public function media(string $accountId, string $chatId, string $messageId, array $query, string $requestId, float $timeout = 10.0): array
    {
        return $this->request('GET', "/internal/v1/accounts/{$accountId}/chats/{$chatId}/messages/{$messageId}/media", $query, $requestId, $timeout);
    }

    /** @param array<string, mixed> $query
     * @return array<string, mixed>
     */
    public function updates(string $accountId, array $query, string $requestId): array
    {
        return $this->request('GET', "/internal/v1/accounts/{$accountId}/updates", $query, $requestId, self::UPDATES_TIMEOUT);
    }

    /** @param array<string, mixed> $lease
     * @return array<string, mixed>
     */
    public function interest(string $method, string $accountId, string $chatId, string $viewId, array $lease, string $requestId): array
    {
        return $this->request($method, "/internal/v1/accounts/{$accountId}/chats/{$chatId}/interests/{$viewId}", $lease, $requestId);
    }

    public function releasePrincipalInterests(string $type, string $id, string $requestId): void
    {
        $this->request('DELETE', '/internal/v1/interests/principal', [
            'principal_type' => $type,
            'principal_id' => $id,
        ], $requestId);
    }

    /** @param array<string, mixed> $command
     * @return array<string, mixed>
     */
    public function sendMessage(string $accountId, string $chatId, array $command, string $requestId): array
    {
        try {
            $response = $this->client($requestId)->timeout(12)->send('POST', "/internal/v1/accounts/{$accountId}/chats/{$chatId}/messages", [
                'json' => $command,
            ]);
        } catch (ConnectionException $exception) {
            if (self::neverReached($exception)) {
                throw new ApiException('service.tdlib_unavailable', 503);
            }
            throw new ApiException('operation.outcome_unknown', 504);
        }
        if ($response->serverError() && ! in_array($response->status(), [503, 504], true)) {
            throw new ApiException('operation.outcome_unknown', 504);
        }

        return $this->decode($response);
    }

    /** @param list<string> $operationIds
     * @return array<string, mixed>
     */
    public function sendStatus(string $accountId, array $operationIds, string $requestId): array
    {
        return $this->request('GET', "/internal/v1/accounts/{$accountId}/sends", [
            'ids' => implode(',', $operationIds),
        ], $requestId);
    }

    private static function neverReached(ConnectionException $exception): bool
    {
        $message = $exception->getMessage();

        return str_contains($message, 'cURL error 6:') || str_contains($message, 'cURL error 7:') || str_contains($message, 'Connection refused') || str_contains($message, 'Could not resolve host');
    }

    private function client(string $requestId): PendingRequest
    {
        return Http::baseUrl(config()->string('telebezel.tdlib.base_url'))->withToken(config()->string('telebezel.tdlib.token'))->withHeaders([
            'X-Request-ID' => $requestId,
        ])->acceptJson()->asJson()->connectTimeout(1)->timeout(10);
    }

    /** @param array<string, mixed> $payload
     * @return array<string, mixed>
     */
    private function request(string $method, string $path, array $payload, string $requestId, float $timeout = 10.0): array
    {
        try {
            $response = $this->client($requestId)->connectTimeout(min(1.0, $timeout))->timeout($timeout)->send($method, $path, $method === 'GET' ? [
                'query' => $payload,
            ] : [
                'json' => $payload,
            ]);
        } catch (ConnectionException) {
            throw new ApiException('service.tdlib_unavailable', 503);
        }

        return $this->decode($response);
    }

    /** @return array<string, mixed> */
    private function decode(Response $response): array
    {
        $json = $response->json();
        if (! is_array($json)) {
            throw new ApiException('service.tdlib_unavailable', 503);
        }
        if ($response->successful()) {
            $data = $json['data'] ?? null;
            if (! is_array($data)) {
                throw new ApiException('service.tdlib_unavailable', 503);
            }
            try {
                return Values::object($data);
            } catch (ApiException) {
                throw new ApiException('service.tdlib_unavailable', 503);
            }
        }
        $safeCodes = ['account.not_found', 'account.gone', 'authorization.invalid_code', 'authorization.invalid_password', 'authorization.code_expired', 'authorization.invalid_state', 'authorization.flood_wait', 'authorization.unsupported_state', 'authorization.unsupported_delivery', 'operation.conflict', 'operation.outcome_unknown', 'storage.missing', 'storage.identity_mismatch', 'storage.corrupt', 'storage.unsafe_path', 'storage.invalid_key', 'storage.io_error', 'storage.volume_in_use', 'configuration.missing', 'configuration.invalid', 'configuration.environment_mismatch', 'service.busy', 'service.stopping', 'telegram.operation_failed', 'proxy.unreachable', 'chat.not_found', 'message.not_found', 'message.cache_miss', 'cursor.invalid', 'cursor.unusable', 'sync.resync_required', 'read.deadline', 'interest.limit_reached'];
        $error = $json['error'] ?? null;
        $code = is_array($error) ? $error['code'] ?? null : null;
        if (! is_string($code) || ! in_array($code, $safeCodes, true)) {
            throw new ApiException('service.tdlib_unavailable', 503);
        }
        $status = in_array($response->status(), [404, 409, 410, 422, 429, 502, 503, 504], true) ? $response->status() : 502;
        throw new ApiException($code, $status, self::retryAfter($response->header('Retry-After')) ?? ($status === 429 ? self::DEFAULT_RETRY_AFTER : null));
    }

    public static function retryAfter(string $header): ?int
    {
        $header = trim($header);
        if ($header === '') {
            return null;
        }
        if (ctype_digit($header)) {
            return min((int) $header, self::MAXIMUM_RETRY_AFTER);
        }
        $date = DateTimeImmutable::createFromFormat(DATE_RFC7231, $header);
        if ($date === false) {
            return null;
        }

        return max(0, min($date->getTimestamp() - time(), self::MAXIMUM_RETRY_AFTER));
    }
}
