<?php

declare(strict_types=1);

namespace App\Http\Requests;

use Illuminate\Validation\Rule;

final class ListMessagesRequest extends ApiFormRequest
{
    /** @return array<string, mixed> */
    public function rules(): array
    {
        return [
            'view_id' => ['required', 'uuid'],
            'limit' => ['sometimes', 'integer', 'between:1,50'],
            'cursor' => ['sometimes', 'string', 'max:4096'],
            'retry_cursor' => [Rule::prohibitedIf($this->has('cursor')), 'sometimes', 'string', 'max:4096'],
            'ids' => [Rule::prohibitedIf($this->hasAny(['cursor', 'retry_cursor', 'before_message_id'])), 'sometimes', 'string', 'regex:/\A[1-9][0-9]{0,18}(,[1-9][0-9]{0,18}){0,19}\z/'],
            'before_message_id' => [Rule::prohibitedIf($this->hasAny(['cursor', 'retry_cursor'])), 'sometimes', 'string', 'regex:/\A[1-9][0-9]{0,18}\z/'],
        ];
    }
}
