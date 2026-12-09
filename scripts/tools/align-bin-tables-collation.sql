-- Harmonisation des collations : aligne les 3 tables utf8mb4_bin
-- sur utf8mb4_0900_ai_ci comme les 12 autres tables de la base.
--
-- QUAND L'EXÉCUTER : un jour, pas urgent. La connexion est déjà alignée
-- sur 0900_ai_ci (config/database.js charset), donc ce n'est plus bloquant.
-- À faire pour éviter les surprises sur de futures jointures entre ces
-- tables et les tables 0900_ai_ci.
--
-- OÙ : console TiDB Cloud (SQL Editor) ou tout client MySQL pointant sur TiDB.
-- RISQUE : faible — tables petites (sessions, external_log_sources,
-- recommendation_frequency), mais CONVERT TO verrouille la table le temps
-- de la réécriture. À faire hors heures de pointe.
--
-- VÉRIFICATION APRÈS : relancer `node scripts/tools/check-collations.js`
-- → doit afficher 15 tables en utf8mb4_0900_ai_ci, 0 en utf8mb4_bin.

ALTER TABLE sessions CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
ALTER TABLE external_log_sources CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
ALTER TABLE recommendation_frequency CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
