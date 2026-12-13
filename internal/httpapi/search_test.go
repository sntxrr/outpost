package httpapi

import "testing"

func TestWorkspaceSearchQueryScoping(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name       string
		raw        string
		wantQuery  string
		wantPillar string
	}{
		// Leading in:<app> tokens (case-insensitive, tabs/whitespace tolerant).
		{name: "in_mail", raw: "in:mail invoice", wantQuery: "invoice", wantPillar: "mail"},
		{name: "in_email_alias", raw: "  In:Email\tfrom:alice ", wantQuery: "from:alice", wantPillar: "mail"},
		{name: "in_drive", raw: "in:drive #project-id", wantQuery: "#project-id", wantPillar: "drive"},
		{name: "in_notes", raw: "in:notes #work/q2", wantQuery: "#work/q2", wantPillar: "notes"},
		{name: "in_calendar", raw: "in:calendar standup", wantQuery: "standup", wantPillar: "calendar"},
		{name: "in_contacts", raw: "in:contacts baker", wantQuery: "baker", wantPillar: "contacts"},
		{name: "in_tasks", raw: "in:tasks #urgent", wantQuery: "#urgent", wantPillar: "tasks"},
		{name: "in_drive_empty_tail", raw: "in:drive   ", wantQuery: "", wantPillar: "drive"},
		{name: "in_mail_with_account_after", raw: "in:mail in:work invoice", wantQuery: "in:work invoice", wantPillar: "mail"},
		{name: "in_drive_with_trash_after", raw: "in:drive in:trash #project", wantQuery: "in:trash #project", wantPillar: "drive"},
		{name: "in_tasks_with_archive_after", raw: "in:tasks in:archive #work", wantQuery: "in:archive #work", wantPillar: "tasks"},

		// Existing <app>: prefixes stay untouched.
		{name: "legacy_drive_no_space", raw: `DrIvE:"cafe atlas" ext:md`, wantQuery: `"cafe atlas" ext:md`, wantPillar: "drive"},
		{name: "legacy_notes_space", raw: `notes: #field -draft`, wantQuery: `#field -draft`, wantPillar: "notes"},
		{name: "legacy_mail_account_named_drive", raw: "mail: in:drive invoice", wantQuery: "in:drive invoice", wantPillar: "mail"},
		{name: "legacy_tasks_bare_number", raw: "tasks:1", wantQuery: "1", wantPillar: "tasks"},

		// Non-app in: tokens and non-leading tokens stay unscoped.
		{name: "in_trash_unscoped", raw: "in:trash #project", wantQuery: "in:trash #project", wantPillar: ""},
		{name: "in_archive_unscoped", raw: "in:archive budget", wantQuery: "in:archive budget", wantPillar: ""},
		{name: "in_anywhere_unscoped", raw: "in:anywhere budget", wantQuery: "in:anywhere budget", wantPillar: ""},
		{name: "in_mail_account_unscoped", raw: "in:work budget", wantQuery: "in:work budget", wantPillar: ""},
		{name: "in_mailbox_prefix_boundary", raw: "in:mailbox budget", wantQuery: "in:mailbox budget", wantPillar: ""},
		{name: "in_drive2_prefix_boundary", raw: "in:drive2 budget", wantQuery: "in:drive2 budget", wantPillar: ""},
		{name: "negated_in_drive_unscoped", raw: "-in:drive budget", wantQuery: "-in:drive budget", wantPillar: ""},
		{name: "quoted_in_drive_unscoped", raw: `"in:drive" budget`, wantQuery: `"in:drive" budget`, wantPillar: ""},
		{name: "non_leading_in_drive_unscoped", raw: "budget in:drive", wantQuery: "budget in:drive", wantPillar: ""},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			gotQuery, gotPillar := workspaceSearchQuery(tc.raw)
			if gotQuery != tc.wantQuery || gotPillar != tc.wantPillar {
				t.Fatalf("workspaceSearchQuery(%q) = (%q, %q), want (%q, %q)",
					tc.raw, gotQuery, gotPillar, tc.wantQuery, tc.wantPillar)
			}
		})
	}
}

func TestQueryHasTagFilter(t *testing.T) {
	t.Parallel()

	cases := []struct {
		raw  string
		want bool
	}{
		{"#project", true},
		{"#Work/Q2", true},
		{"-#archive", true},
		{"-#archive budget", true},
		{"tag:work", true},
		{"-tag:work", true},
		{"tag:#work/q2", true},
		{`tag:"work/q2"`, true},
		{"in:trash #project", true},
		{"budget #project", true},

		// Plain-text fallbacks, quoted strings, and standalone property equalities stay false.
		{"budget", false},
		{"#828", false},
		{"-#828", false},
		{"#foo!", false},
		{"##heading", false},
		{`"#project"`, false},
		{`-"#project"`, false},
		{`"tag:work"`, false},
		{"--#archive", false},
		{"status = #done", false},
		{"tag:foo!", false},
		{"tag:828", false},
	}

	for _, tc := range cases {
		if got := queryHasTagFilter(tc.raw); got != tc.want {
			t.Fatalf("queryHasTagFilter(%q) = %v, want %v", tc.raw, got, tc.want)
		}
	}
}
