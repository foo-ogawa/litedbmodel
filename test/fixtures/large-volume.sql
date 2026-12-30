-- The rows of the large-volume tests of the three languages: a statement a line, the same in every database.
-- Users 1 to 20,000. Author 1 has 50,000 posts, 2 has 999, 3 has 1,000, 4 has 1,001, and each of 5 to 20,000 one (post 53,001 on).
DROP VIEW IF EXISTS conf_post_counts
DROP TABLE IF EXISTS conf_tags
DROP TABLE IF EXISTS conf_posts
DROP TABLE IF EXISTS conf_users
DROP TABLE IF EXISTS conf_digits
CREATE TABLE conf_digits (d INT NOT NULL)
INSERT INTO conf_digits VALUES (0), (1), (2), (3), (4), (5), (6), (7), (8), (9)
CREATE TABLE conf_users (id INT PRIMARY KEY, name TEXT, post_count INT NOT NULL DEFAULT 0)
CREATE TABLE conf_posts (id INT PRIMARY KEY, author_id INT NOT NULL, title TEXT NOT NULL, status TEXT, created_at TEXT NOT NULL)
CREATE TABLE conf_tags (id INT PRIMARY KEY, post_id INT NOT NULL, label TEXT)
INSERT INTO conf_users (id, name) SELECT n + 1, 'user' FROM (SELECT a.d + 10 * b.d + 100 * c.d + 1000 * e.d + 10000 * f.d AS n FROM conf_digits a CROSS JOIN conf_digits b CROSS JOIN conf_digits c CROSS JOIN conf_digits e CROSS JOIN conf_digits f) q WHERE n < 20000
INSERT INTO conf_posts SELECT n + 1, CASE WHEN n < 50000 THEN 1 WHEN n < 50999 THEN 2 WHEN n < 51999 THEN 3 WHEN n < 53000 THEN 4 ELSE n - 52995 END, 'title', 'live', '2026-01-01' FROM (SELECT a.d + 10 * b.d + 100 * c.d + 1000 * e.d + 10000 * f.d AS n FROM conf_digits a CROSS JOIN conf_digits b CROSS JOIN conf_digits c CROSS JOIN conf_digits e CROSS JOIN conf_digits f) q WHERE n < 72996
DROP TABLE conf_digits
