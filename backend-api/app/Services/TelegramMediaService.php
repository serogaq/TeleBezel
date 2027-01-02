<?php

declare(strict_types=1);

namespace App\Services;

use App\Cache\MediaCacheKeys;
use App\Contracts\MediaRenderer;
use App\Contracts\MonotonicClock;
use App\Contracts\RenditionStore;
use App\Contracts\Repositories\AccessTokenRepository;
use App\Contracts\TdlibGateway;
use App\Data\AccountData;
use App\Data\Input;
use App\Data\MediaSpec;
use App\Data\PrincipalContext;
use App\Data\TelegramId;
use App\Enums\AccountLifecycle;
use App\Exceptions\ApiException;
use App\Support\Tbi;
use Illuminate\Contracts\Cache\Lock;
use Illuminate\Support\Facades\Cache;

// Prepares a message image for a watch. Every request is authorised and
// checked against Telegram first; the rendition cache only saves the work.
final readonly class TelegramMediaService
{
    public const string PIPELINE = '1';

    private const int SOURCE_LIMIT = 1048576;

    private const int DEADLINE_NANOSECONDS = 12000000000;

    private const float STEP_MINIMUM = 0.5;

    private const int LOCK_SECONDS = 15;

    private const array STATES = ['ready', 'downloading', 'preparing', 'spoiler', 'restricted', 'unsupported', 'unavailable', 'none'];

    public function __construct(private TelegramAccountService $accounts, private TdlibGateway $tdlib, private MediaRenderer $renderer, private RenditionStore $renditions, private AccessTokenRepository $tokens, private MonotonicClock $clock) {}

    /** @return array<string, mixed> */
    public function media(string $uuid, string $chatId, string $messageId, Input $input, PrincipalContext $principal, string $requestId): array
    {
        $deadline = $this->clock->nanoseconds() + self::DEADLINE_NANOSECONDS;
        $chat = new TelegramId($chatId, 'chat.not_found');
        $message = new TelegramId($messageId, 'message.not_found');
        $account = $this->assertReadable($uuid, $requestId);
        $spec = MediaSpec::fromInput($input);
        $query = [
            'index' => $input->has('index') ? $input->integer('index') : 0,
            'min_side' => max($spec->width, $spec->height),
            'reveal' => $input->has('reveal') && $input->string('reveal') === '1' ? 1 : 0,
        ];
        $descriptor = $this->tdlib->media($uuid, $chat->value, $message->value, $query + [
            'bytes' => 0,
        ], $requestId, $this->remaining($deadline));
        $result = $this->describe($descriptor);
        if ($result['state'] !== 'ready') {
            return $result;
        }
        $key = $this->key($uuid, $descriptor, $spec);
        $result['variant'] = $key;
        if ($input->has('known_variant') && hash_equals($key, $input->string('known_variant'))) {
            return $result + [
                'unchanged' => true,
            ];
        }
        $rendition = $this->renditions->get($uuid, $key);
        $header = $rendition === null ? null : Tbi::inspect($rendition, $spec);
        if ($rendition === null || $header === null) {
            $prepared = $this->prepare($account, $principal, $chat->value, $message->value, $query, $result, $spec, $deadline, $requestId);
            if (! is_string($prepared)) {
                return $prepared;
            }
            $rendition = $prepared;
            $header = Tbi::inspect($rendition, $spec) ?? throw new ApiException('service.media_unavailable', 503);
        }

        return $result + [
            'rendition' => [
                'tag' => $header['tag'],
                'width' => $header['width'],
                'height' => $header['height'],
                'shape' => $header['shape'],
                'format' => 'p'.$header['bits'],
                'crc32' => $header['crc'],
                'bytes_base64' => base64_encode($rendition),
            ],
        ];
    }

    /** @param array<string, int> $query
     * @param  array{state: string, retry_after: int|null, index: int, count: int, item_message_id: string, has_spoiler: bool, variant: string}  $result
     * @return string|array<string, mixed>
     */
    private function prepare(AccountData $account, PrincipalContext $principal, string $chat, string $message, array $query, array $result, MediaSpec $spec, int $deadline, string $requestId): string|array
    {
        $busy = [
            'state' => 'preparing',
            'retry_after' => 1,
        ] + $result;
        $single = Cache::lock(MediaCacheKeys::render($result['variant']), self::LOCK_SECONDS);
        if ($single->get() !== true) {
            return $busy;
        }
        try {
            $cached = $this->renditions->get($account->id, $result['variant']);
            if ($cached !== null && Tbi::inspect($cached, $spec) !== null) {
                $this->assertStillAuthorized($account, $principal, $requestId);

                return $cached;
            }
            $slot = Cache::lock(MediaCacheKeys::slot(), self::LOCK_SECONDS);
            if ($slot->get() !== true) {
                return $busy;
            }
            try {
                return $this->render($account, $principal, $chat, $message, $query, $result, $spec, $deadline, $requestId, $busy);
            } finally {
                $this->release($slot);
            }
        } finally {
            $this->release($single);
        }
    }

    /** @param array<string, int> $query
     * @param  array{state: string, retry_after: int|null, index: int, count: int, item_message_id: string, has_spoiler: bool, variant: string}  $result
     * @param  array<string, mixed>  $busy
     * @return string|array<string, mixed>
     */
    private function render(AccountData $account, PrincipalContext $principal, string $chat, string $message, array $query, array $result, MediaSpec $spec, int $deadline, string $requestId, array $busy): string|array
    {
        if ($this->remaining($deadline) < self::STEP_MINIMUM) {
            return $busy;
        }
        $source = $this->tdlib->media($account->id, $chat, $message, $query + [
            'bytes' => 1,
        ], $requestId, $this->remaining($deadline));
        $fresh = $this->describe($source);
        if ($fresh['state'] !== 'ready') {
            return $fresh;
        }
        $key = $result['variant'];
        if ($fresh['item_message_id'] !== $result['item_message_id'] || $this->key($account->id, $source, $spec) !== $key) {
            return $busy;
        }
        $encoded = $source['bytes_base64'] ?? null;
        $bytes = is_string($encoded) && strlen($encoded) <= intdiv(self::SOURCE_LIMIT * 4, 3) + 4 ? base64_decode($encoded, true) : false;
        if ($bytes === false || $bytes === '' || strlen($bytes) > self::SOURCE_LIMIT) {
            throw new ApiException('service.tdlib_unavailable', 503);
        }
        if ($this->remaining($deadline) < self::STEP_MINIMUM) {
            return $busy;
        }
        try {
            $rendition = $this->renderer->render($bytes, $spec, $requestId, min(5.0, $this->remaining($deadline)));
        } catch (ApiException $exception) {
            if ($exception->errorCode === 'media.unsupported') {
                return [
                    'state' => 'unsupported',
                    'retry_after' => null,
                ] + $result;
            }
            if ($exception->errorCode === 'media.busy') {
                return $busy;
            }
            throw $exception;
        }
        if (Tbi::inspect($rendition, $spec) === null) {
            throw new ApiException('service.media_unavailable', 503);
        }
        if ($this->remaining($deadline) < self::STEP_MINIMUM) {
            return $busy;
        }
        $confirmed = $this->tdlib->media($account->id, $chat, $message, $query + [
            'bytes' => 0,
        ], $requestId, $this->remaining($deadline));
        $fresh = $this->describe($confirmed);
        $this->assertStillAuthorized($account, $principal, $requestId);
        if ($fresh['state'] !== 'ready') {
            return $fresh;
        }
        if ($fresh['item_message_id'] !== $result['item_message_id'] || $this->key($account->id, $confirmed, $spec) !== $key) {
            return $busy;
        }
        $this->renditions->put($account->id, $key, $rendition);

        return $rendition;
    }

    private function release(Lock $lock): void
    {
        try {
            $lock->release();
        } catch (\Throwable) {
        }
    }

    private function remaining(int $deadline): float
    {
        return max(0.0, ($deadline - $this->clock->nanoseconds()) / 1000000000);
    }

    private function assertReadable(string $uuid, string $requestId): AccountData
    {
        $account = $this->accounts->find($uuid, false, $requestId);
        if ($account->lifecycle !== AccountLifecycle::Active) {
            throw new ApiException('authorization.invalid_state', 409);
        }

        return $account;
    }

    private function assertStillAuthorized(AccountData $account, PrincipalContext $principal, string $requestId): void
    {
        if (! $this->tokens->active($principal->id)) {
            throw new ApiException('auth.unauthorized', 401);
        }
        $current = $this->assertReadable($account->id, $requestId);
        if ($current->authorization_generation !== $account->authorization_generation || $current->storage_generation !== $account->storage_generation) {
            throw new ApiException('authorization.invalid_state', 409);
        }
    }

    /** @param array<string, mixed> $descriptor
     * @return array{state: string, retry_after: int|null, index: int, count: int, item_message_id: string, has_spoiler: bool}
     */
    private function describe(array $descriptor): array
    {
        $state = $descriptor['state'] ?? null;
        $index = $descriptor['index'] ?? null;
        $count = $descriptor['count'] ?? null;
        $item = $descriptor['item_message_id'] ?? null;
        $retry = $descriptor['retry_after'] ?? null;
        if (! is_string($state) || ! in_array($state, self::STATES, true) || ! is_int($index) || ! is_int($count) || $count < 1 || $count > 10
            || $index < 0 || $index >= $count || ! is_string($item) || preg_match('/\A[1-9][0-9]{0,18}\z/', $item) !== 1) {
            throw new ApiException('service.tdlib_unavailable', 503);
        }

        return [
            'state' => $state,
            'retry_after' => is_int($retry) && $retry > 0 ? min($retry, 30) : null,
            'index' => $index,
            'count' => $count,
            'item_message_id' => $item,
            'has_spoiler' => ($descriptor['has_spoiler'] ?? false) === true,
        ];
    }

    /** @param array<string, mixed> $descriptor */
    private function key(string $uuid, array $descriptor, MediaSpec $spec): string
    {
        $fence = is_array($descriptor['fence'] ?? null) ? $descriptor['fence'] : [];
        $source = is_array($descriptor['source'] ?? null) ? $descriptor['source'] : [];
        $text = static fn (mixed $value): string => is_scalar($value) ? (string) $value : '';
        $unique = $text($source['unique_id'] ?? null);
        if ($unique === '' || $text($fence['runtime_epoch'] ?? null) === '') {
            throw new ApiException('service.tdlib_unavailable', 503);
        }

        return MediaCacheKeys::rendition($uuid, $text($fence['storage_generation'] ?? null), $text($fence['authorization_generation'] ?? null),
            $text($fence['runtime_epoch']), $text($descriptor['item_message_id'] ?? null), $unique, $spec->canonical(), self::PIPELINE);
    }
}
