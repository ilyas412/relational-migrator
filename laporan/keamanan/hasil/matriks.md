| Rute | Minimal | Cakupan B | anon | viewer | viewA | operator | opA | admin |
|---|---|---|---|---|---|---|---|---|
| `GET /api/auth/me` | viewer |  | 401 | 200 | 200 | 200 | 200 | 200 |
| `GET /api/connections` | viewer |  | 401 | 200 | 200 | 200 | 200 | 200 |
| `GET /api/connections/:id` | viewer | ya | 401 | 200 | 404 | 200 | 404 | 200 |
| `POST /api/connections/test` | operator | ya | 401 | 403 | 403 | 200 | 404 | 200 |
| `POST /api/connections` | operator |  | 401 | 403 | 403 | 400 | 400 | 400 |
| `PUT /api/connections/:id` | operator | ya | 401 | 403 | 404 | 400 | 404 | 400 |
| `DELETE /api/connections/:buang` | operator |  | 401 | 403 | 404 | 200 | 404 | 200 |
| `DELETE /api/connections/:id` | operator | ya | 401 | 403 | 404 | 409 | 404 | - |
| `POST /api/connections/:id/test` | viewer | ya | 401 | 200 | 404 | 200 | 404 | 200 |
| `GET /api/connections/:id/schema` | viewer | ya | 401 | 200 | 404 | 200 | 404 | 200 |
| `POST /api/connections/:id/schema` | viewer | ya | 401 | 400 | 404 | 400 | 404 | 400 |
| `POST /api/connections/:id/prerequisites` | viewer | ya | 401 | 200 | 404 | 200 | 404 | 200 |
| `GET /api/connections/:id/tables/public.pelanggan/sample` | viewer | ya | 401 | 200 | 404 | 200 | 404 | 200 |
| `POST /api/connections/:id/check-unique` | viewer | ya | 401 | 400 | 404 | 400 | 404 | 400 |
| `GET /api/dashboard` | viewer |  | 401 | 200 | 200 | 200 | 200 | 200 |
| `GET /api/workers` | viewer |  | 401 | 200 | 200 | 200 | 200 | 200 |
| `GET /api/jobs` | viewer |  | 401 | 200 | 200 | 200 | 200 | 200 |
| `POST /api/jobs` | operator | ya | 401 | 403 | 403 | 200 | 404 | 200 |
| `GET /api/jobs/:id` | viewer | ya | 401 | 200 | 404 | 200 | 404 | 200 |
| `PATCH /api/jobs/:id` | operator | ya | 401 | 403 | 404 | 200 | 404 | 200 |
| `POST /api/jobs/:id/start` | operator | ya | 401 | 403 | 404 | 200 | 404 | 409 |
| `POST /api/jobs/:id/pause` | operator | ya | 401 | 403 | 404 | 200 | 404 | 409 |
| `POST /api/jobs/:id/resume` | operator | ya | 401 | 403 | 404 | 200 | 404 | 409 |
| `POST /api/jobs/:id/cancel` | operator | ya | 401 | 403 | 404 | 200 | 404 | 409 |
| `POST /api/jobs/:id/stop` | operator | ya | 401 | 403 | 404 | 400 | 404 | 400 |
| `POST /api/jobs/:id/restart-snapshot` | operator | ya | 401 | 403 | 404 | 200 | 404 | 409 |
| `POST /api/jobs/:id/use-latest-pipeline` | operator | ya | 401 | 403 | 404 | 409 | 404 | 409 |
| `DELETE /api/jobs/:buang` | operator |  | 401 | 403 | 403 | 200 | 200 | 200 |
| `GET /api/jobs/:id/logs` | viewer | ya | 401 | 200 | 404 | 200 | 404 | 200 |
| `GET /api/jobs/:id/errors` | viewer | ya | 401 | 200 | 404 | 200 | 404 | 200 |
| `POST /api/jobs/:id/errors/retry` | operator | ya | 401 | 403 | 404 | 200 | 404 | 200 |
| `POST /api/jobs/:id/errors/ignore` | operator | ya | 401 | 403 | 404 | 400 | 404 | 400 |
| `GET /api/jobs/:id/throughput` | viewer | ya | 401 | 200 | 404 | 200 | 404 | 200 |
| `GET /api/jobs/:id/validations` | viewer | ya | 401 | 200 | 404 | 200 | 404 | 200 |
| `POST /api/jobs/:id/validations` | operator | ya | 401 | 403 | 404 | 400 | 404 | 400 |
| `GET /api/validations/:id` | viewer | ya | 401 | 200 | 404 | 200 | 404 | 200 |
| `GET /api/notifications/channels` | admin |  | 401 | 403 | 403 | 403 | 403 | 200 |
| `POST /api/notifications/channels` | admin |  | 401 | 403 | 403 | 403 | 403 | 400 |
| `PATCH /api/notifications/channels/:id` | admin |  | 401 | 403 | 403 | 403 | 403 | 404 |
| `DELETE /api/notifications/channels/:id` | admin |  | 401 | 403 | 403 | 403 | 403 | 404 |
| `POST /api/notifications/test` | admin |  | 401 | 403 | 403 | 403 | 403 | 400 |
| `GET /api/notifications/history` | admin |  | 401 | 403 | 403 | 403 | 403 | 200 |
| `POST /api/notifications/deliveries/:id/retry` | admin |  | 401 | 403 | 403 | 403 | 403 | 400 |
| `GET /api/pipelines` | viewer |  | 401 | 200 | 200 | 200 | 200 | 200 |
| `GET /api/pipelines/:id` | viewer | ya | 401 | 200 | 404 | 200 | 404 | 200 |
| `GET /api/pipelines/:id/versions` | viewer | ya | 401 | 200 | 404 | 200 | 404 | 200 |
| `POST /api/pipelines` | operator | ya | 401 | 403 | 403 | 200 | 404 | 409 |
| `PUT /api/pipelines/:id` | operator | ya | 401 | 403 | 404 | 400 | 404 | 400 |
| `DELETE /api/pipelines/:buang` | operator |  | 401 | 403 | 403 | 200 | 200 | 200 |
| `POST /api/pipelines/draft` | operator | ya | 401 | 403 | 403 | 200 | 404 | 200 |
| `POST /api/pipelines/plan` | viewer | ya | 401 | 200 | 404 | 200 | 404 | 200 |
| `POST /api/pipelines/preview` | viewer | ya | 401 | 200 | 404 | 200 | 404 | 200 |
| `GET /api/settings/app` | viewer |  | 401 | 200 | 200 | 200 | 200 | 200 |
| `PUT /api/settings/app` | admin |  | 401 | 403 | 403 | 403 | 403 | 200 |
| `POST /api/schedule/preview` | viewer |  | 401 | 200 | 200 | 200 | 200 | 200 |
| `GET /api/users` | admin |  | 401 | 403 | 403 | 403 | 403 | 200 |
| `POST /api/users` | admin |  | 401 | 403 | 403 | 403 | 403 | 400 |
| `PATCH /api/users/:id` | admin |  | 401 | 403 | 403 | 403 | 403 | 404 |
| `GET /api/audit` | admin |  | 401 | 403 | 403 | 403 | 403 | 200 |
