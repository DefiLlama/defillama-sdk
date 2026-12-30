// an rpc refusing a request because of how much it was used, whatever the request was
export const RATE_LIMIT_PATTERN = /\b429\b|rate[- ]?limit|too many requests|throttl|quota|compute units|(?:daily|monthly|request) (?:request )?limit/i
