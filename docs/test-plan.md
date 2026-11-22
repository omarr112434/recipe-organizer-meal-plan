# Test Plan: Meal Plan and Shopping List API

Normal, invalid and security cases for the Meal Plan and Shopping List service.
Every row is an automated test in `backend/tests/api.test.js`, so the whole table can be run again with one command.

- Actual results recorded on **Sun, 22 Nov 2026 15:00:06 UTC** against **DynamoDB on Floci (floci/floci:latest in GitHub Actions)**.
- Result: **58 of 58 passed**.
- Run again: double-click `TEST-ON-FLOCI.bat` (needs only Docker), or `cd backend` and `npm run test:floci`. Both rewrite this file.
- The same requests can be sent by hand with `backend/requests.http` (VS Code REST Client) or the Postman collection in `evidence/`.
- Tokens: user 1 is `demo-user-1`, user 2 is `demo-user-2` (made with `npm run dev-token`).

| Test ID | Type | What we test | Request | Expected Result | Actual Result | Pass/Fail |
|---|---|---|---|---|---|---|
| T01 | Normal | Health check | `GET /api/health` | 200 | 200 | Pass |
| T02 | Normal | List my recipes for the planner | `GET /api/recipes?q=sou` | 200 | 200 | Pass |
| T03 | Normal | Create a weekly plan (date given is a Wednesday) | `POST /api/mealplans` | 201 | 201 | Pass |
| T04 | Normal | Open the plan using any day of that week | `GET /api/mealplans?week=2026-11-22` | 200 | 200 | Pass |
| T05 | Normal | Drag a recipe into Monday dinner | `POST /api/mealplans/{id}/entries` | 201 | 201 | Pass |
| T06 | Normal | Copy Koshari to Thursday dinner | `POST /api/mealplans/{id}/entries` | 201 | 201 | Pass |
| T07 | Normal | Move the copy to Friday lunch | `PATCH /api/mealplans/{id}/entries/{id}` | 200 | 200 | Pass |
| T08 | Normal | Remove Greek salad from the plan | `DELETE /api/mealplans/{id}/entries/{id}` | 204 | 204, no body | Pass |
| T09 | Normal | Generate the week's shopping list | `POST /api/mealplans/{id}/shoppinglist` | 201 | 201 | Pass |
| T10 | Normal | Open the shopping list | `GET /api/shoppinglists/{id}` | 200 | 200 | Pass |
| T11 | Normal | Tick off milk | `PATCH /api/shoppinglists/{id}/items/{id}` | 200 | 200 | Pass |
| T12 | Normal | Edit onion to 4 (already have some) | `PATCH /api/shoppinglists/{id}/items/{id}` | 200 | 200 | Pass |
| T13 | Normal | Generate the list again (ticks and edits are kept) | `POST /api/mealplans/{id}/shoppinglist` | 201 | 201 | Pass |
| T14 | Invalid | Create a plan for 30 February | `POST /api/mealplans` | 400; VALIDATION_ERROR | 400; VALIDATION_ERROR | Pass |
| T15 | Invalid | Create a plan for a week that already has one | `POST /api/mealplans` | 409; PLAN_EXISTS | 409; PLAN_EXISTS | Pass |
| T16 | Invalid | Open a plan with ?week=next-week | `GET /api/mealplans?week=next-week` | 400; VALIDATION_ERROR | 400; VALIDATION_ERROR | Pass |
| T17 | Invalid | Open a week that has no plan | `GET /api/mealplans?week=2027-01-04` | 404; PLAN_NOT_FOUND | 404; PLAN_NOT_FOUND | Pass |
| T18 | Invalid | Add a recipe on day "funday" | `POST /api/mealplans/{id}/entries` | 400; VALIDATION_ERROR | 400; VALIDATION_ERROR | Pass |
| T19 | Invalid | Add a 5th recipe to the same slot | `POST /api/mealplans/{id}/entries` | 400; VALIDATION_ERROR | 400; VALIDATION_ERROR | Pass |
| T20 | Invalid | Add an entry with Content-Type text/plain | `POST /api/mealplans/{id}/entries` | 415; UNSUPPORTED_MEDIA_TYPE | 415; UNSUPPORTED_MEDIA_TYPE | Pass |
| T21 | Invalid | Add an entry with a trailing comma in the JSON | `POST /api/mealplans/{id}/entries` | 400; VALIDATION_ERROR | 400; VALIDATION_ERROR | Pass |
| T22 | Invalid | Move an entry id that does not exist | `PATCH /api/mealplans/{id}/entries/{id}` | 404; ENTRY_NOT_FOUND | 404; ENTRY_NOT_FOUND | Pass |
| T23 | Invalid | Set an item quantity to -2 | `PATCH /api/shoppinglists/{id}/items/{id}` | 400; VALIDATION_ERROR | 400; VALIDATION_ERROR | Pass |
| T24 | Invalid | Edit an item with an empty body {} | `PATCH /api/shoppinglists/{id}/items/{id}` | 400; VALIDATION_ERROR | 400; VALIDATION_ERROR | Pass |
| T25 | Invalid | Generate a list for a plan with no recipes | `POST /api/mealplans/{id}/shoppinglist` | 400; VALIDATION_ERROR | 400; VALIDATION_ERROR | Pass |
| T26 | Invalid | Unknown route | `PATCH /api/fake-url` | 404; ROUTE_NOT_FOUND | 404; ROUTE_NOT_FOUND | Pass |
| T27 | Security | Open a plan without logging in | `GET /api/mealplans?week=2026-11-16` | 401; UNAUTHORIZED | 401; UNAUTHORIZED | Pass |
| T28 | Security | Use an expired token | `GET /api/mealplans?week=2026-11-16` | 401; UNAUTHORIZED | 401; UNAUTHORIZED | Pass |
| T29 | Security | Use a token signed with a made-up secret | `GET /api/mealplans?week=2026-11-16` | 401; UNAUTHORIZED | 401; UNAUTHORIZED | Pass |
| T30 | Security | Use an unsigned token ("alg": "none") | `GET /api/mealplans?week=2026-11-16` | 401; UNAUTHORIZED | 401; UNAUTHORIZED | Pass |
| T31 | Security | Use a token with role "superuser" | `GET /api/mealplans?week=2026-11-16` | 401; UNAUTHORIZED | 401; UNAUTHORIZED | Pass |
| T32 | Security | User 2 adds an entry to user 1's plan | `POST /api/mealplans/{id}/entries` | 404; PLAN_NOT_FOUND | 404; PLAN_NOT_FOUND | Pass |
| T33 | Security | User 2 opens user 1's shopping list | `GET /api/shoppinglists/{id}` | 404; LIST_NOT_FOUND | 404; LIST_NOT_FOUND | Pass |
| T34 | Security | User 2 edits an item in user 1's list | `PATCH /api/shoppinglists/{id}/items/{id}` | 404; LIST_NOT_FOUND | 404; LIST_NOT_FOUND | Pass |
| T35 | Security | User 2 opens the same week | `GET /api/mealplans?week=2026-11-16` | 404; PLAN_NOT_FOUND | 404; PLAN_NOT_FOUND | Pass |
| T36 | Security | User 1 adds user 2's recipe to their plan | `POST /api/mealplans/{id}/entries` | 404; RECIPE_NOT_FOUND | 404; RECIPE_NOT_FOUND | Pass |
| T37 | Security | Create a plan with userId and id in the body | `POST /api/mealplans` | 201 | 201 | Pass |
| T38 | Security | Rename an item to <script>alert(1)</script> | `PATCH /api/shoppinglists/{id}/items/{id}` | 400; VALIDATION_ERROR | 400; VALIDATION_ERROR | Pass |
| T39 | Security | Browser request from another website | `GET /api/health with Origin: http://evil.example` | no Access-Control-Allow-Origin header | no Access-Control-Allow-Origin header | Pass |
| T40 | Security | Body that is a JSON array instead of an object | `POST /api/mealplans` | 400; VALIDATION_ERROR | 400; VALIDATION_ERROR | Pass |
| T41 | Normal | Add "Paper towels" (in no recipe) to the list | `POST /api/shoppinglists/{id}/items` | 201 | 201 | Pass |
| T42 | Normal | Remove salt from the list (have plenty) | `DELETE /api/shoppinglists/{id}/items/{id}` | 204 | 204, no body | Pass |
| T43 | Normal | Open the list after adding a recipe to the plan | `GET /api/shoppinglists/{id}` | 200 | 200 | Pass |
| T44 | Normal | Add 500 ml milk to the pantry | `POST /api/pantry/items` | 201 | 201 | Pass |
| T45 | Normal | Update the list after filling the pantry | `POST /api/mealplans/{id}/shoppinglist` | 201 | 201 | Pass |
| T46 | Normal | Change the milk at home to 2 l | `PATCH /api/pantry/items/{id}` | 200 | 200 | Pass |
| T47 | Normal | Remove the oil from the pantry | `DELETE /api/pantry/items/{id}` | 204 | 204, no body | Pass |
| T48 | Invalid | Add a list item without a name | `POST /api/shoppinglists/{id}/items` | 400; VALIDATION_ERROR | 400; VALIDATION_ERROR | Pass |
| T49 | Invalid | Add "Milk" again in another kind of unit | `POST /api/pantry/items` | 409; PANTRY_ITEM_EXISTS | 409; PANTRY_ITEM_EXISTS | Pass |
| T50 | Invalid | Add a pantry item with quantity "lots" | `POST /api/pantry/items` | 400; VALIDATION_ERROR | 400; VALIDATION_ERROR | Pass |
| T51 | Security | User 2 deletes user 1's plan | `DELETE /api/mealplans/{id}` | 404; PLAN_NOT_FOUND | 404; PLAN_NOT_FOUND | Pass |
| T52 | Security | User 2 adds an item to user 1's list | `POST /api/shoppinglists/{id}/items` | 404; LIST_NOT_FOUND | 404; LIST_NOT_FOUND | Pass |
| T53 | Security | User 2 edits an item in user 1's pantry | `PATCH /api/pantry/items/{id}` | 404; PANTRY_ITEM_NOT_FOUND | 404; PANTRY_ITEM_NOT_FOUND | Pass |
| T54 | Security | Add a pantry item called <img src=x onerror=alert(1)> | `POST /api/pantry/items` | 400; VALIDATION_ERROR | 400; VALIDATION_ERROR | Pass |
| T55 | Security | Open the pantry without a token | `GET /api/pantry` | 401; UNAUTHORIZED | 401; UNAUTHORIZED | Pass |
| T56 | Security | User role calls the admin-only delete | `DELETE /api/admin/users/demo-user-2/mealplan-data` | 403; FORBIDDEN | 403; FORBIDDEN | Pass |
| T57 | Normal | Delete the week's plan | `DELETE /api/mealplans/{id}` | 204 | 204, no body | Pass |
| T58 | Normal | Admin deletes user 2's plans, lists and pantry | `DELETE /api/admin/users/demo-user-2/mealplan-data` | 200 | 200 | Pass |

## What the security cases cover

| Threat (proposal section 6.4) | Tests |
|---|---|
| 5. Another user changes the id in the URL (IDOR) | T32, T33, T34, T35 |
| 6. Using another user's recipe in your own plan | T36 |
| 7. Script typed into an item name (stored XSS) | T38 (plus the page only uses textContent) |
| Missing, expired, forged or unsigned tokens | T27, T28, T29, T30, T31 |
| Client setting server-owned fields (id, userId) | T37 |
| Other websites calling the API from a browser (CORS) | T39 |
| Error responses leaking internal details | T21, T40 |
| Another user deletes my plan, changes my list or my pantry (IDOR) | T51, T52, T53 |
| Script typed into a pantry item name (stored XSS) | T54 |
| Pantry without logging in | T55 |
| A normal user calls an admin-only endpoint (role checked in the backend) | T56 |
| Two tabs saving at once overwrite each other (lost update) | `tests/storage.test.js` (version check on every save) |
