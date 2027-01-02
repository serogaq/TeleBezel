<?php

declare(strict_types=1);

namespace App\Http\Requests;

final class LookupSendRequest extends ApiFormRequest
{
    /** @return array<string, mixed> */
    public function rules(): array
    {
        return [
            'key' => ['required', 'string', 'min:8', 'max:200'],
        ];
    }
}
