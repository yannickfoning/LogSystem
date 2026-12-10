# Proposition de nomenclature des erreurs API

Statut : **proposition à valider**. Aucun code n'a été ajouté aux routes ou aux middlewares dans cette étape.

## Convention proposée

- Une réponse d'erreur conserve son champ `error` actuel pour compatibilité et ajoute un champ `code` stable.
- Le client cherche d'abord `api.error.<code>` dans i18n. Si la clé n'existe pas, il affiche le message API existant.
- Les erreurs d'exécution (`e.message`, `error.message`) utilisent un code générique par domaine et un texte utilisateur stable, sans tenter d'énumérer le contenu imprévisible de l'exception.
- Les codes déjà en circulation (`DB_UNAVAILABLE`, `DB_CONNECTION_LOST`, `SUMMARY_ERROR`, `TRENDS_ERROR`, `TOP_ERRORS_ERROR`, `REC_FREQ_ERROR`) sont conservés.
- Les lignes identiques sont regroupées. Les numéros indiquent chaque occurrence repérée.

L'inventaire couvre les littéraux des champs de réponse `error` dans `routes/**/*.js`, les erreurs HTTP du serveur et des middlewares, ainsi que les messages Multer construits par table. Les réponses de succès dans un champ `message` ne sont pas codées ici. Les valeurs runtime de `error.message` sont décrites dans une section distincte.

## Routes

| Fichier et ligne(s) | Message actuel | Code proposé |
|---|---|---|
| `routes/admin.js:125` | Erreur lors de la récupération du statut système | `ADMIN_SYSTEM_STATUS_FAILED` |
| `routes/admin.js:142,176,238,280,310,333,377,447,481,549,627,639,675,712,726,740,758,807,895,989,1026,1070,1117` | Erreur serveur (littéral ou fallback si `e.message` est absent) | `ADMIN_UNEXPECTED_ERROR` |
| `routes/admin.js:155` | Email déjà utilisé | `ADMIN_EMAIL_ALREADY_EXISTS` |
| `routes/admin.js:188` | Vous ne pouvez pas modifier votre propre rôle | `ADMIN_SELF_ROLE_CHANGE_DENIED` |
| `routes/admin.js:194` | Vous ne pouvez pas vous désactiver | `ADMIN_SELF_DEACTIVATION_DENIED` |
| `routes/admin.js:218,435` | Aucun champ à modifier | `ADMIN_NO_FIELDS_TO_UPDATE` |
| `routes/admin.js:248` | Vous ne pouvez pas supprimer votre propre compte | `ADMIN_SELF_DELETE_DENIED` |
| `routes/admin.js:258` | Impossible de supprimer le dernier administrateur actif | `ADMIN_LAST_ACTIVE_ADMIN_REQUIRED` |
| `routes/admin.js:266` | Utilisateur non trouvé | `ADMIN_USER_NOT_FOUND` |
| `routes/admin.js:443,458,468` | Règle non trouvée | `ADMIN_RULE_NOT_FOUND` |
| `routes/admin.js:495` | Status invalide. Accepté: new, read, dismissed | `ADMIN_ALERT_STATUS_INVALID` |
| `routes/admin.js:500` | Alert ID invalide | `ADMIN_ALERT_ID_INVALID` |
| `routes/admin.js:509` | Alert non trouvée | `ADMIN_ALERT_NOT_FOUND` |
| `routes/api/error-suggestions.js:20` | [EN] error_type or message parameter required | `RECS_SUGGESTION_INPUT_REQUIRED` |
| `routes/api/error-suggestions.js:45,70` | [EN] Authentication required | `AUTH_UNAUTHENTICATED` |
| `routes/api/error-suggestions.js:51` | [EN] Error group not found | `RECS_ERROR_GROUP_NOT_FOUND` |
| `routes/api/recommendations-advanced.js:66` | Erreur serveur (réponse déjà munie de `REC_FREQ_ERROR`) | `REC_FREQ_ERROR` **(existant)** |
| `routes/api/recommendations-advanced.js:81` | Catégorie invalide | `RECS_CATEGORY_INVALID` |
| `routes/api/recommendations-advanced.js:104,162` | Erreur serveur | `RECS_UNEXPECTED_ERROR` |
| `routes/api/search.js:304` | Impossible de charger les motifs récurrents | `SEARCH_PATTERNS_LOAD_FAILED` |
| `routes/api/search.js:358` | Longueur mot-clé: 1-500 caractères | `SEARCH_KEYWORD_LENGTH_INVALID` |
| `routes/api/search.js:362` | Date de fin doit être après date de début | `SEARCH_DATE_RANGE_INVALID` |
| `routes/api/search.js:527` | Erreur lors de la recherche | `SEARCH_QUERY_FAILED` |
| `routes/api/search.js:621` | Erreur lors de la récupération du répertoire des erreurs | `SEARCH_ERROR_DIRECTORY_FAILED` |
| `routes/api/search.js:715` | Erreur lors du calcul des tendances | `SEARCH_TRENDS_FAILED` |
| `routes/api/search.js:779` | Erreur lors de la récupération des métadonnées | `SEARCH_METADATA_FAILED` |
| `routes/auth.js:54` | Identifiants invalides | `AUTH_INVALID_CREDENTIALS` |
| `routes/auth.js:87,100` | Erreur de session | `AUTH_SESSION_ERROR` |
| `routes/auth.js:111,170,209` | Erreur serveur | `AUTH_UNEXPECTED_ERROR` |
| `routes/auth.js:145,147` | Erreur lors de la déconnexion | `AUTH_LOGOUT_FAILED` |
| `routes/auth.js:153,160,176` | Non authentifié | `AUTH_UNAUTHENTICATED` |
| `routes/auth.js:180` | Utilisateur non trouvé | `AUTH_USER_NOT_FOUND` |
| `routes/auth.js:183` | Mot de passe actuel incorrect | `AUTH_CURRENT_PASSWORD_INVALID` |
| `routes/dashboard/top-errors-advanced.js:175,227` | Erreur serveur | `DASH_UNEXPECTED_ERROR` |
| `routes/dashboard/top-errors-advanced.js:194` | Groupe non trouvé | `DASH_ERROR_GROUP_NOT_FOUND` |
| `routes/dashboard.js:48` | Authentification requise | `AUTH_UNAUTHENTICATED` |
| `routes/dashboard.js:77,95,117,136,638,691,714,744,768,799,825,844,930,989` | Erreur serveur | `DASH_UNEXPECTED_ERROR` |
| `routes/dashboard.js:111` | Alerte introuvable | `DASH_ALERT_NOT_FOUND` |
| `routes/dashboard.js:157` | Base de données indisponible | `DB_UNAVAILABLE` **(existant)** |
| `routes/dashboard.js:271` | Base de données indisponible ou Erreur serveur | `DB_CONNECTION_LOST` / `SUMMARY_ERROR` **(existants)** |
| `routes/dashboard.js:301` | Dates invalides | `DASH_DATE_RANGE_INVALID` |
| `routes/dashboard.js:304` | La date de début doit être antérieure à la date de fin | `DASH_DATE_RANGE_INVALID` |
| `routes/dashboard.js:480` | Base de données indisponible ou Erreur serveur | `DB_CONNECTION_LOST` / `TRENDS_ERROR` **(existants)** |
| `routes/dashboard.js:556` | Base de données indisponible ou Erreur serveur | `DB_CONNECTION_LOST` / `TOP_ERRORS_ERROR` **(existants)** |
| `routes/dashboard.js:784` | Alerte non trouvée | `DASH_ALERT_NOT_FOUND` |
| `routes/dashboard.js:980` | ID invalide | `DASH_ALERT_ID_INVALID` |
| `routes/external-sources.js:52` | [EN] Failed to fetch external sources | `EXTSRC_LIST_FAILED` |
| `routes/external-sources.js:121` | [EN] Failed to create external source | `EXTSRC_CREATE_FAILED` |
| `routes/external-sources.js:190` | [EN] No fields to update | `EXTSRC_NO_FIELDS_TO_UPDATE` |
| `routes/external-sources.js:225` | [EN] Failed to update external source | `EXTSRC_UPDATE_FAILED` |
| `routes/external-sources.js:245,278,314` | [EN] External source not found | `EXTSRC_NOT_FOUND` |
| `routes/external-sources.js:261` | [EN] Failed to delete external source | `EXTSRC_DELETE_FAILED` |
| `routes/external-sources.js:295` | [EN] Connection test failed | `EXTSRC_CONNECTION_TEST_FAILED` |
| `routes/external-sources.js:320` | [EN] Webhooks are passive, cannot start polling | `EXTSRC_WEBHOOK_POLLING_UNSUPPORTED` |
| `routes/external-sources.js:333` | [EN] Failed to start polling | `EXTSRC_POLLING_START_FAILED` |
| `routes/external-sources.js:355` | [EN] Failed to stop polling | `EXTSRC_POLLING_STOP_FAILED` |
| `routes/external-sources.js:369` | [EN] Failed to get poller status | `EXTSRC_POLLER_STATUS_FAILED` |
| `routes/external-sources.js:383` | [EN] Failed to initialize external sources | `EXTSRC_INITIALIZATION_FAILED` |
| `routes/import.js:759` | Aucun fichier fourni | `IMPORT_FILE_REQUIRED` |
| `routes/import.js:814` | Erreur lors de l'import | `IMPORT_UNEXPECTED_ERROR` |
| `routes/import.js:882,920,977,1126` | Erreur serveur | `IMPORT_UNEXPECTED_ERROR` |
| `routes/import.js:895,935,989,1041` | Job non trouvé | `IMPORT_JOB_NOT_FOUND` |
| `routes/import.js:1025` | Erreur lors de l’annulation de l’import | `IMPORT_CANCEL_FAILED` |
| `routes/import.js:1103` | Erreur lors du calcul du résumé | `IMPORT_SUMMARY_FAILED` |
| `routes/logs-ingestion.js:40` | [EN] Logs array is required and must not be empty | `LOGS_BATCH_REQUIRED` |
| `routes/logs-ingestion.js:44` | [EN] Too many logs in batch (max 1000) | `LOGS_BATCH_TOO_LARGE` |
| `routes/logs-ingestion.js:164` | [EN] Batch ingestion failed | `LOGS_BATCH_INGESTION_FAILED` |
| `routes/logs-ingestion.js:219` | [EN] Failed to fetch ingestion stats | `LOGS_INGESTION_STATS_FAILED` |
| `routes/logs-ingestion.js:268,301,331,367,427,455` | Erreur serveur | `LOGS_UNEXPECTED_ERROR` |
| `routes/logs-ingestion.js:390` | Job non trouvé | `LOGS_JOB_NOT_FOUND` |
| `routes/logs.js:131` | Trop de résultats (10K max). Affinez votre recherche. | `LOGS_CSV_RESULT_LIMIT_EXCEEDED` |
| `routes/logs.js:145` | Erreur export CSV | `LOGS_CSV_EXPORT_FAILED` |
| `routes/logs.js:161` | Trop de résultats pour PDF. Max 10K. Affinez votre recherche. | `LOGS_PDF_RESULT_LIMIT_EXCEEDED` |
| `routes/logs.js:185` | Erreur export PDF | `LOGS_PDF_EXPORT_FAILED` |
| `routes/logs.js:238` | Erreur calcul des décomptes | `LOGS_COUNTS_FAILED` |
| `routes/logs.js:294` | Erreur récupération logs | `LOGS_LIST_FAILED` |
| `routes/logs.js:317` | Groupe d'erreur non trouvé | `LOGS_ERROR_GROUP_NOT_FOUND` |
| `routes/logs.js:376` | Erreur lors de l'analyse | `LOGS_ANALYSIS_FAILED` |
| `routes/logs.js:385,453,607` | Authentification requise | `AUTH_UNAUTHENTICATED` |
| `routes/logs.js:491` | Erreur repertoire des logs | `LOGS_DIRECTORY_FAILED` |
| `routes/logs.js:501,611` | Log non trouvé | `LOGS_LOG_NOT_FOUND` |
| `routes/logs.js:504,623` | Erreur serveur | `LOGS_UNEXPECTED_ERROR` |
| `routes/logs.js:527` | Alerte non trouvée ou non autorisée | `LOGS_ALERT_NOT_FOUND_OR_FORBIDDEN` |
| `routes/logs.js:539` | Erreur lors de la suppression de l'alerte | `LOGS_ALERT_DELETE_FAILED` |
| `routes/logs.js:604` | ID invalide | `LOGS_ID_INVALID` |
| `routes/logs.js:618` | Log non trouvé ou accès refusé | `LOGS_LOG_NOT_FOUND_OR_FORBIDDEN` |
| `routes/recommendations.js:189` | Identifiant de log invalide | `RECS_LOG_ID_INVALID` |
| `routes/recommendations.js:195` | Log introuvable | `RECS_LOG_NOT_FOUND` |
| `routes/recommendations.js:208,227,265,289,335,370,394,430` | Erreur serveur | `RECS_UNEXPECTED_ERROR` |
| `routes/recommendations.js:238,300,346,381` | Acces refuse | `RECS_ACCESS_DENIED` |
| `routes/recommendations.js:275,350,385` | ID invalide | `RECS_ID_INVALID` |
| `routes/recommendations.js:285,355,388` | Recommendation introuvable | `RECS_NOT_FOUND` |
| `routes/recommendations.js:306` | La recommandation est requise | `RECS_TEXT_REQUIRED` |
| `routes/recommendations.js:322` | Cette recommandation existe déjà. | `RECS_DUPLICATE` |
| `routes/recommendations.js:405` | ID de groupe invalide | `RECS_ERROR_GROUP_ID_INVALID` |
| `routes/recommendations.js:406` | La solution est requise | `RECS_SOLUTION_REQUIRED` |
| `routes/recommendations.js:413` | Groupe d erreurs introuvable | `RECS_ERROR_GROUP_NOT_FOUND` |
| `routes/share.js:24` | [EN] Email address required | `SHARE_EMAIL_REQUIRED` |
| `routes/share.js:28,57,82` | [EN] Log IDs array required | `SHARE_LOG_IDS_REQUIRED` |
| `routes/share.js:39` | [EN] Failed to share via email (fallback si `error.message` absent) | `SHARE_EMAIL_FAILED` |
| `routes/share.js:53` | [EN] Phone number required | `SHARE_PHONE_REQUIRED` |
| `routes/share.js:68` | [EN] Failed to share via WhatsApp (fallback si `error.message` absent) | `SHARE_WHATSAPP_FAILED` |
| `routes/share.js:91` | [EN] Failed to generate shareable link (fallback si `error.message` absent) | `SHARE_LINK_GENERATION_FAILED` |
| `routes/share.js:118` | [EN] Failed to get sharing configuration | `SHARE_CONFIGURATION_FAILED` |

## Serveur et middlewares

| Fichier et ligne(s) | Message actuel | Code proposé |
|---|---|---|
| `server.js:140` | Trop de tentatives de connexion. Réessayez dans 15 minutes. | `RATE_LIMIT_AUTH` |
| `server.js:273` | Erreur interne du serveur | `SERVER_UNEXPECTED_ERROR` |
| `lib/rateLimiter.js:11` | Trop d'imports. Réessayez dans 1 heure. | `RATE_LIMIT_IMPORT` |
| `lib/rateLimiter.js:20` | Trop de recherches. Réessayez dans une minute. | `RATE_LIMIT_SEARCH` |
| `lib/rateLimiter.js:29` | Trop de requêtes d'ingestion. Réessayez dans une minute. | `RATE_LIMIT_INGESTION` |
| `middleware/auth.js:46,60,107` | Authentification requise | `AUTH_UNAUTHENTICATED` |
| `middleware/auth.js:53` | Session révoquée. Veuillez vous reconnecter. | `AUTH_SESSION_REVOKED` |
| `middleware/auth.js:68,115` | Session révoquée ou base de données indisponible. Veuillez vous reconnecter. | `AUTH_SESSION_CHECK_UNAVAILABLE` |
| `middleware/auth.js:71` | Accès refusé. Rôle admin requis. | `AUTH_ADMIN_ROLE_REQUIRED` |
| `middleware/csrf.js:63` | Token CSRF manquant pour requête authentifiée | `CSRF_TOKEN_MISSING` |
| `middleware/csrf.js:70,76,79` | Token CSRF invalide | `CSRF_TOKEN_INVALID` |
| `middleware/scopeGuard.js:16,65,85` | Non authentifié | `SCOPE_UNAUTHENTICATED` |
| `middleware/scopeGuard.js:69` | Accès administrateur requis | `SCOPE_ADMIN_REQUIRED` |
| `middleware/scopeGuard.js:102` | Erreur vérification scope | `SCOPE_CHECK_FAILED` |
| `middleware/validation.js:95,101` | Messages Zod spécifiques aux champs (critères de purge, plage de dates) | `VALIDATION_FAILED` |
| `middleware/validation.js:128` | [EN] Validation failed | `VALIDATION_FAILED` |
| `middleware/validation.js:132` | [EN] Validation error | `VALIDATION_FAILED` |
| `middleware/validation.js:127-132` | `details` contient des messages Zod variables selon les champs invalides | `VALIDATION_FAILED` pour toutes les erreurs Zod ; texte client générique : FR « Veuillez vérifier les champs saisis » / EN “Please check the fields you entered.” Aucun code par règle. |
| `routes/import.js:1138-1145` | Trop de fichiers ; Champ de fichier inattendu ; Fichier trop volumineux : la limite de taille configurée a été dépassée. ; Erreur de téléversement | Respectivement `IMPORT_FILE_COUNT_EXCEEDED`, `IMPORT_UNEXPECTED_FILE_FIELD`, `IMPORT_FILE_TOO_LARGE`, `IMPORT_UPLOAD_FAILED` |
| `routes/import.js:1145,1150` | Message fourni par Multer ou par la validation d’upload (`err.message`) | `IMPORT_UPLOAD_FAILED` ou code précis selon `err.code` |

## Erreurs runtime transmises telles quelles

Ces valeurs ne sont pas des messages littéraux stables. Dans les réponses JSON elles proviennent principalement de `e.message`, `error.message`, `err.message` ou de messages d'erreur produits par une dépendance. Proposition de code générique par domaine :

| Fichier(s) | Message actuel | Code proposé |
|---|---|---|
| `routes/admin.js` | Texte runtime de l'exception | `ADMIN_UNEXPECTED_ERROR` |
| `routes/api/error-suggestions.js`, `routes/api/recommendations-advanced.js` | Texte runtime de l'exception | `RECS_UNEXPECTED_ERROR` |
| `routes/api/search.js` | Texte runtime de l'exception | `SEARCH_UNEXPECTED_ERROR` |
| `routes/auth.js`, `middleware/auth.js` | Texte runtime de l'exception ou du stockage de session | `AUTH_UNEXPECTED_ERROR` |
| `routes/dashboard.js`, `routes/dashboard/top-errors-advanced.js` | Texte runtime de l'exception | `DASH_UNEXPECTED_ERROR`, sauf codes métier existants listés plus haut |
| `routes/external-sources.js` | Texte runtime de l'exception | `EXTSRC_UNEXPECTED_ERROR` |
| `routes/import.js` | Texte runtime de l'exception ou de Multer | `IMPORT_UNEXPECTED_ERROR` ou code d'upload précis |
| `routes/logs-ingestion.js`, `routes/logs.js` | Texte runtime de l'exception | `LOGS_UNEXPECTED_ERROR` |
| `routes/recommendations.js` | Texte runtime de l'exception | `RECS_UNEXPECTED_ERROR` |
| `routes/share.js` | Texte runtime de l'exception | `SHARE_UNEXPECTED_ERROR` |
| `middleware/scopeGuard.js` | Texte runtime de l'exception | `SCOPE_CHECK_FAILED` |
| `middleware/csrf.js`, `middleware/validation.js` | Erreur runtime de vérification/parsing | `CSRF_VALIDATION_FAILED` / `VALIDATION_FAILED` |
| `server.js:236` | Texte runtime de l’erreur de requête DB de `/health` | `DB_UNAVAILABLE` **(existant)** |
| `server.js:273` | Erreur runtime du gestionnaire Express | `SERVER_UNEXPECTED_ERROR` |

Les codes runtime ne devraient pas obliger à exposer le texte brut d'une exception au client. Si la compatibilité impose de garder le champ `error` actuel dans un premier temps, il peut rester inchangé pendant que le client traduit à partir de `code`.

## Codes existants et points à valider

- Codes existants repérés : `DB_UNAVAILABLE`, `DB_CONNECTION_LOST`, `SUMMARY_ERROR`, `TRENDS_ERROR`, `TOP_ERRORS_ERROR`, `REC_FREQ_ERROR`.
- Certains messages identiques sont regroupés par sémantique (`Authentification requise` / `Non authentifié` → `AUTH_UNAUTHENTICATED`).
- Des messages actuellement anglais ou sans accents sont marqués `[EN]` et devraient être remplacés par des traductions via les codes retenus.
- Cette proposition n'affecte pas les réponses de succès `message`, les logs serveur, ni les validations métier qui ne sont pas envoyées au client.
