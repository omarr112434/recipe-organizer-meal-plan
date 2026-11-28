// Where the Auth / Import API is, for every page of this service. Loaded FIRST on each page.
//   ''  = the same address as the page (START.bat: nginx on localhost:8080 serves pages AND API)
// The S3 website (infra/deploy/deploy-web.sh) gets a copy of this file with the API's full address,
// because a bucket can only serve files: the pages there must call the API on its own address.
// Nothing here is secret: every visitor can read this file.
window.API_ORIGIN = window.API_ORIGIN || '';
