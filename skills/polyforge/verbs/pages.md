# pages — showing the user a web page from the browser

The host's page shows the user a page the session made, on a computer and on a phone, with no
host name in the link.

## A web server that is running

When you start a web server in this host for the user to open (a dev server, a prototype), serve it
under the base path `/preview/<port>/` (Vite: `--base /preview/<port>/`; Next.js:
`basePath: '/preview/<port>'`) and give the user the link as that path, `/preview/<port>/`, with no
host name: the host's page opens it, on a phone too.

## A static page

When you make a static page for the user to view in a browser (a report, a prototype, a chart), put
it in the workspace's `www/` folder, in a folder of its own: `<workspace>/www/<folder>/index.html`,
its CSS, scripts and images beside it under relative paths. Give the user the link
`/files/<workspace folder name>/<folder>/` with no host name (for `/workspace/acme` that is
`/files/acme/<folder>/`): the host serves `www/` there, on a phone too. No server is needed.
