atest models

Prices per 1M tokens.

Standard

Batch

Flex

Fast mode

Standard

|               | Short context | | | | Long context | | | |
| ------------- | ------------- | ------------ | ------------ | ------- | ------------ | ------------ | ------------ | ------- |
| Model         | Input         | Cached input | Cache writes | Output  | Input        | Cached input | Cache writes | Output  |
| gpt-5.6-sol   | $5.00         | $0.50        | $6.25        | $30.00  | $10.00       | $1.00        | $12.50       | $45.00  |
| gpt-5.6-terra | $2.00         | $0.20        | $2.50        | $12.00  | $4.00        | $0.40        | $5.00        | $18.00  |
| gpt-5.6-luna  | $0.20         | $0.02        | $0.25        | $1.20   | $0.40        | $0.04        | $0.50        | $1.80   |
| gpt-5.5       | $5.00         | $0.50        | -            | $30.00  | $10.00       | $1.00        | -            | $45.00  |
| gpt-5.5-pro   | $30.00        | -            | -            | $180.00 | $60.00       | -            | -            | $270.00 |
| gpt-5.4       | $2.50         | $0.25        | -            | $15.00  | $5.00        | $0.50        | -            | $22.50  |
| gpt-5.4-mini  | $0.75         | $0.075       | -            | $4.50   | -            | -            | -            | -       |
| gpt-5.4-nano  | $0.20         | $0.02        | -            | $1.25   | -            | -            | -            | -       |
| gpt-5.4-pro   | $30.00        | -            | -            | $180.00 | $60.00       | -            | -            | $270.00 |

Regional processing (data residency) endpoints are charged a 10% uplift for models released on or after March 5, 2026, that are eligible for data residency. See our [Your data](https://developers.openai.com/api/docs/guides/your-data) guide for supported regions and processing details. [OpenAI models in Amazon Bedrock](https://developers.openai.com/api/docs/guides/amazon-bedrock) are billed through AWS and may differ from direct OpenAI pricing.  

Priority processing was renamed Fast mode on July 30, 2026. You can use either `service_tier: "priority"` or `service_tier: "fast"` in your API requests. [Learn more about Fast mode](https://developers.openai.com/api/docs/guides/fast-mode).

All models

|               | Short context | | | | Long context | | | |
| ------------- | ------------- | ------------ | ------------ | ------ | ------------ | ------------ | ------------ | ------- |
| Model         | Input         | Cached input | Cache writes | Output | Input        | Cached input | Cache writes | Output  |
| gpt-5.6-sol   | $2.50         | $0.25        | $3.125       | $15.00 | $5.00        | $0.50        | $6.25        | $22.50  |
| gpt-5.6-terra | $1.00         | $0.10        | $1.25        | $6.00  | $2.00        | $0.20        | $2.50        | $9.00   |
| gpt-5.6-luna  | $0.10         | $0.01        | $0.125     