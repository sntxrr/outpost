package db_test

import (
	"fmt"
	"io/fs"
	"regexp"
	"strconv"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/db"
)

var migrationName = regexp.MustCompile(`^([0-9]{5})_[a-z0-9_]+\.sql$`)

// TestMigrationNumbersUniqueAndContiguous fails a branch whose migration
// collides with one main gained after the branch started. Two PRs that each
// add a migration with the same number merge without a git conflict, so this
// test is what stops the second one. Fix it by renumbering the branch's new
// migrations after main's highest and regenerating sqlc (see ADR-0025).
func TestMigrationNumbersUniqueAndContiguous(t *testing.T) {
	t.Parallel()
	entries, err := fs.ReadDir(db.MigrationsFS(), ".")
	if err != nil {
		t.Fatal(err)
	}
	names := make([]string, 0, len(entries))
	for _, entry := range entries {
		names = append(names, entry.Name())
	}
	if err := checkMigrationNumbers(names); err != nil {
		t.Fatal(err)
	}
}

func TestCheckMigrationNumbersRejectsCollisionsAndGaps(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name  string
		files []string
		want  string
	}{
		{"contiguous", []string{"00001_a.sql", "00002_b.sql", "00003_c.sql"}, ""},
		{"collision", []string{"00001_a.sql", "00002_b.sql", "00002_c.sql"}, "00002_b.sql and 00002_c.sql share number 2"},
		{"gap", []string{"00001_a.sql", "00002_b.sql", "00004_c.sql"}, "00004_c.sql is number 4; want 3"},
		{"not from one", []string{"00002_a.sql"}, "00002_a.sql is number 2; want 1"},
		{"bad name", []string{"00001_a.sql", "2_b.sql"}, "2_b.sql is not named 000NN_<name>.sql"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			err := checkMigrationNumbers(tc.files)
			got := ""
			if err != nil {
				got = err.Error()
			}
			if !strings.Contains(got, tc.want) || (tc.want == "") != (err == nil) {
				t.Fatalf("checkMigrationNumbers(%v) = %v; want error containing %q", tc.files, err, tc.want)
			}
		})
	}
}

// checkMigrationNumbers requires names, in directory order, to be numbered
// 1, 2, 3, ... with no number used twice and none skipped.
func checkMigrationNumbers(names []string) error {
	byNumber := map[int]string{}
	for i, name := range names {
		m := migrationName.FindStringSubmatch(name)
		if m == nil {
			return fmt.Errorf("migration %s is not named 000NN_<name>.sql", name)
		}
		number, err := strconv.Atoi(m[1])
		if err != nil {
			return fmt.Errorf("migration %s: %w", name, err)
		}
		if other, ok := byNumber[number]; ok {
			return fmt.Errorf("migrations %s and %s share number %d; renumber the newer migration and regenerate sqlc (see ADR-0025)", other, name, number)
		}
		byNumber[number] = name
		if number != i+1 {
			return fmt.Errorf("migration %s is number %d; want %d (no gaps)", name, number, i+1)
		}
	}
	return nil
}
