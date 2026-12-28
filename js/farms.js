// Fazenda por equipe: cada KML de fazenda pertence a uma equipe (team_id),
// ou a todas (team_id: null). O admin vê todas; cada equipe vê só as suas
// e as marcadas para todas.
//
// Fazendas antigas (sem o campo team_id) eram gravadas só com o team_label de
// quem importou: ficam com essa equipe; importadas pelo admin, com todas.

/** Id da equipe dona da fazenda: id, null (todas) ou undefined (não achou). */
export function farmTeamId(farm, teams = []) {
  if ('team_id' in farm) return farm.team_id ?? null;
  if (!farm.team_label || farm.team_label === 'Admin') return null;
  return teams.find((t) => t.label === farm.team_label)?.id;
}

/** A sessão (equipe ou admin) pode ver esta fazenda? */
export function farmVisibleTo(farm, session) {
  if (!session || session.role === 'admin') return true;
  if ('team_id' in farm) return farm.team_id == null || farm.team_id === session.team_id;
  return !farm.team_label || farm.team_label === 'Admin' || farm.team_label === session.team_label;
}
