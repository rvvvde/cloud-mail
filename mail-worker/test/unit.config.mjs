// Run SQLite unit tests independently of the Wrangler integration environment.
export default {
	resolve: { preserveSymlinks: true },
	test: { include: ['test/**/*.test.{js,mjs}'] }
};
