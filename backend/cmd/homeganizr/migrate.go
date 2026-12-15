package main

import (
	"log/slog"

	"github.com/spf13/cobra"

	"github.com/homeganizr/homeganizr/backend/internal/config"
	"github.com/homeganizr/homeganizr/backend/internal/migrate"
)

func newMigrateCmd(level *slog.LevelVar) *cobra.Command {
	cmd := &cobra.Command{
		Use:   "migrate",
		Short: "Run database migrations",
	}
	for _, a := range []struct {
		action migrate.Action
		short  string
	}{
		{migrate.Up, "Apply all pending migrations"},
		{migrate.Down, "Revert the latest migration"},
		{migrate.DownAll, "Revert every migration, down to version zero"},
		{migrate.CheckEmpty, "Fail unless the database is at version zero with no migration object left"},
		{migrate.Status, "Show migration status"},
	} {
		cmd.AddCommand(&cobra.Command{
			Use:   string(a.action),
			Short: a.short,
			Args:  cobra.NoArgs,
			RunE: func(c *cobra.Command, _ []string) error {
				cfg, err := loadConfig(c, level, config.Config.ValidateMigrate)
				if err != nil {
					return err
				}
				// The migrate status table is command output for a person, the
				// marked exception to "everything goes through the logger".
				return migrate.Run(c.Context(), migrate.Config{DatabaseURL: string(cfg.Migrate.DatabaseURL), AppRole: cfg.Migrate.AppRole}, a.action, c.OutOrStdout()) //nolint:forbidigo // the migrate status table is the command's output
			},
		})
	}
	return cmd
}
