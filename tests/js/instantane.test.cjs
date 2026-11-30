const {test}=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const query=require('../../static/instantane-query.js');
const merge=require('../../static/instantane-merge.js');
const select=(records,search,spec={})=>query.select(records,new URLSearchParams(search),{endpoint:'index',perPage:10,...spec});

test('canonicalisation des lectures : années/filtres arbitraires restent locaux',()=>{
 const base='https://app.test/';
 for(const value of ['/employes?page=92&search=Élodie','/soldes-conges?annee=1987','/calendrier-conges?annee=2048']) assert.equal(query.key(value,base),new URL(value,base).pathname);
 assert.equal(query.key('/rapports?type=conges&page=2',base),'/rapports?type=conges');
 assert.equal(query.key('/rapports',base),'/rapports?type=presences');
 assert.equal(query.key('/recrutement/offres/nouvelle?demande_id=19',base),'/recrutement/offres/nouvelle?demande_id=19');
});
test('toutes les pages sont calculées depuis le jeu complet et bornées proprement',()=>{
 const records=Array.from({length:37},(_,id)=>({id,nom:'Employé '+String(id).padStart(2,'0'),_search:'Employé '+id}));
 assert.equal(select(records,'page=2').rows[0].record.id,10);
 assert.equal(select(records,'page=999').page,4);assert.equal(select(records,'page=-4').page,1);
 assert.equal(select(records,'search=Employé+36').total,1);
 assert.equal(select(records,'search=introuvable').pages,1);
});
test('tri numérique, tri français et filtres de département ne lisent pas le réseau',()=>{
 const records=[{id:1,nom:'Zoé',salaire:20,departement:'RH'},{id:2,nom:'Élodie',salaire:100,departement:'Informatique'},{id:3,nom:'André',salaire:null,departement:'RH'}];
 assert.deepEqual(select(records,'sort=salaire&order=desc').rows.map(r=>r.record.id),[2,1,3]);
 assert.deepEqual(select(records,'departement=RH').rows.map(r=>r.record.id),[3,1]);
});
test('LIKE conserve les jokers SQL et échappe les métacaractères regex',()=>{
 assert.equal(query.like('nom.a[1]','a[1]'),true);assert.equal(query.like('Jean Dupont','j_an%pont'),true);
 assert.equal(query.like('bbbb','[b]'),false);
});
test('filtres de période, statut, employé et type de congé sont combinables',()=>{
 const records=[{id:1,employe_id:7,date_debut:'2026-04-01',date_fin:'2026-04-09',statut:'approuvé',type_conge:'maladie'},
 {id:2,employe_id:8,date_debut:'2026-05-01',date_fin:'2026-05-03',statut:'en attente',type_conge:'congé payé'}];
 const spec={endpoint:'conges.conges'};
 assert.equal(select(records,'date_debut=2026-04-01&date_fin=2026-04-10&employe_id=7&statut=approuv%C3%A9&type_conge=maladie',spec).total,1);
 assert.equal(select(records,'date_fin=2026-04-08',spec).total,0);
});
test('inventaire, alertes stock, interventions ouvertes, priorité et mes tâches',()=>{
 const stock=[{id:1,quantite:0,seuil_alerte:2},{id:2,quantite:5,seuil_alerte:3}];
 assert.equal(select(stock,'etat=alerte',{endpoint:'parc.materiels'}).total,1);
 assert.equal(select(stock,'etat=rupture',{endpoint:'parc.materiels'}).total,1);
 const records=[{id:1,statut:'signale',priorite:'haute',assigne_user_id:9},{id:2,statut:'repare',priorite:'normale',signale_par_id:8}];
 assert.equal(select(records,'statut=ouvert&priorite=haute&portee=moi',{endpoint:'parc.maintenances',userId:9}).total,1);
});
test('objectifs : mes fiches ; catalogue : archives ; recrutement : favoris',()=>{
 assert.equal(select([{employe_id:3},{employe_id:4}],'miens=1',{endpoint:'objectifs.objectifs_liste',employeeId:3}).total,1);
 assert.equal(select([{active:true},{active:false}],'',{endpoint:'competences.competences_liste'}).total,1);
 assert.equal(select([{active:true},{active:false}],'inactifs=1',{endpoint:'competences.competences_liste'}).total,2);
 assert.equal(select([{favori:true},{favori:false}],'favoris=1',{endpoint:'recrutement.candidats'}).total,1);
});
test('recherche : tous les résultats sont indexés, aperçu tronqué seulement pour afficher',()=>{
 const groups=[{categorie:'employe',resultats:Array.from({length:32},(_,id)=>({id,titre:'Test '+id,_search:'Personne test'}))}];
 assert.equal(query.search(groups,'test').total,32);assert.equal(query.search(groups,'test').groupes[0].resultats.length,4);
 assert.equal(query.search(groups,'test',Infinity).groupes[0].resultats.length,32);
 assert.equal(query.search(groups,'t').total,0);
});
test('fusion : un champ externe inchangé par mon action reste figé',()=>{
 const base={id:1,nom:'Initial',email:'ancien@example.test'};
 const before={id:1,nom:'Changement externe',email:'ancien@example.test'};
 const after={...before,email:'moi@example.test'};
 assert.deepEqual(merge.json(base,before,after),{...base,email:'moi@example.test'});
});
test('fusion : insertion, suppression et ordre par identité, jamais par position de ligne',()=>{
 const base=[{id:1,nom:'A'},{id:2,nom:'B'},{id:3,nom:'C'}];
 const before=[{id:4,nom:'Externe'},{id:2,nom:'B'},{id:3,nom:'C'}];
 const after=[{id:4,nom:'Externe'},{id:5,nom:'Moi'},{id:3,nom:'C modifié'}];
 assert.deepEqual(merge.json(base,before,after),[{id:1,nom:'A'},{id:5,nom:'Moi'},{id:3,nom:'C modifié'}]);
});
test('fusion : une suppression externe seule ne retire pas ma ligne figée',()=>{
 const base=[{id:1},{id:2}];assert.deepEqual(merge.json(base,[{id:1}],[{id:1}]),base);
});
test('compteurs/charts se mettent à jour par delta, pas depuis le total courant',()=>{
 assert.deepEqual(merge.json({count:10},{count:14},{count:15},true),{count:11});
 const base=[{label:'RH',value:2}],before=[{label:'RH',value:4},{label:'Externe',value:1}],after=[{label:'RH',value:5},{label:'Externe',value:1}];
 assert.deepEqual(merge.json(base,before,after,true),[{label:'RH',value:3}]);
 assert.equal(merge.numericText('10 employés','14 employés','15 employés'),'11 employés');
 assert.equal(merge.numericText('4 / 3','8 / 3','8 / 4'),'4 / 4');
});
test('les champs de recherche sont refaits depuis les seules valeurs fusionnées',()=>{
 const base={_terms:{nom:'Initial',email:'a'},_search:'Initial a'};
 const before={_terms:{nom:'Externe',email:'a'},_search:'Externe a'};
 const after={_terms:{nom:'Externe',email:'b'},_search:'Externe b'};
 assert.equal(merge.json(base,before,after)._search,'Initial b');
});
test('pas de stockage disque privé, service worker, remplacement fetch ou évaluation dynamique',()=>{
 for(const file of ['instantane.js','instantane-query.js','instantane-merge.js','instantane-paie.js']) {
  const source=readFileSync(join(__dirname,'../../static',file),'utf8');
  assert.doesNotMatch(source,/\beval\s*\(|new\s+Function\s*\(/);
  assert.doesNotMatch(source,/localStorage|sessionStorage|indexedDB|serviceWorker/);
  assert.doesNotMatch(source,/(?:window\.)?fetch\s*=|\.prototype\s*=/);
 }
});

test('agrégats : une catégorie absente de la copie ne récupère que notre contribution',()=>{
 assert.deepEqual(merge.json([], [{label:'Nouveau',value:4}], [{label:'Nouveau',value:5}], true), [{label:'Nouveau',value:1}]);
 assert.deepEqual(merge.json([{label:'RH',value:5}], [{label:'RH',value:1}], [], true), [{label:'RH',value:4}]);
 assert.deepEqual(merge.json([{label:'RH',value:5}], [], [{label:'RH',value:1}], true), [{label:'RH',value:6}]);
 const before=[{id:'7:2026',employe_id:7,annee:2026,jours:4}];
 assert.deepEqual(merge.json([],before,[{...before[0],jours:6}],true),[{...before[0],jours:2}]);
});
test('totaux français, nombres groupés anglais et décimales gardent leur format',()=>{
 assert.equal(merge.numericText('12,5 j','20,5 j','22,0 j'),'14,0 j');
 assert.equal(merge.numericText('24,000 Ar','124,000 Ar','125,000 Ar'),'25,000 Ar');
 assert.equal(merge.numericText('1,234.50 Ar','2,234.50 Ar','2,235.25 Ar'),'1,235.25 Ar');
});
const payslip=require('../../static/instantane-paie.js');
test('reçu local : accords français et arrondi des lettres identiques au serveur',()=>{
 for(const [n,expected] of [[0,'zéro'],[71,'soixante et onze'],[80,'quatre-vingts'],[81,'quatre-vingt-un'],[91,'quatre-vingt-onze'],[200,'deux cents'],[280,'deux cent quatre-vingts'],[80000,'quatre-vingt mille'],[400000,'quatre cent mille'],[2000000,'deux millions'],[1e12,'1000000000000'],[-80,'moins quatre-vingts'],[80.5,'quatre-vingt-un']]) assert.equal(payslip.words(n),expected+' Ariary');
 assert.equal(payslip.formatted(80.5),'80');assert.equal(payslip.formatted(81.5),'82');
 assert.equal(payslip.formatted(400000),'400\u00a0000');
});
test('reçu local : saisie, date invalide et valeurs vides utilisent les replis connus',()=>{
 const defaults={titre:'FICHE DE PAIE',devise:'Ariary',montant:42000,date_paiement:'2026-11-17',lieu:'Antananarivo'};
 const value=payslip.values(defaults,new URLSearchParams('montant=400+000%2C50&titre=stage&date_paiement=2026-02-30'));
 assert.equal(value.montant,400000.5);assert.equal(value.montant_lettres,'quatre cent mille un Ariary');
 assert.equal(value.titre,'STAGE');assert.equal(value.date_paiement,'2026-11-17');
 assert.equal(payslip.values(defaults,new URLSearchParams('montant=invalide')).montant,42000);
});

test('soldes : prorata mensuel, futur, embauche tardive et allocation manuelle zéro',()=>{
 assert.equal(query.balance('2020-01-01',2026,'2026-03-17',null).acquired,6.2);
 assert.equal(query.balance('2020-01-01',2026,'2026-09-17',null).acquired,18.8);
 assert.equal(query.balance('2026-09-01',2026,'2026-11-17',null).acquired,6.2);
 assert.equal(query.balance('2026-12-01',2026,'2026-11-17',null).acquired,0);
 assert.equal(query.balance(null,2048,'2026-11-17',null).acquired,0);
 assert.equal(query.balance(null,2001,'2026-11-17',null).acquired,25);
 assert.deepEqual(query.balance(null,2001,'2026-11-17',{jours_acquis_manuel:true,jours_acquis:0},2),{manual:true,acquired:0,used:2,remaining:-2});
});
test('arrondi binaire des soldes conforme à Python et sans approximation des égalités',()=>{
 for(const [value,expected] of [[6.25,6.2],[18.75,18.8],[0.15,0.1],[0.25,0.2],[0.35,0.3],[-0.15,-0.1],[-1.25,-1.2],[2.675,2.7],[32.15,32.1]]) assert.equal(query.roundEven(value,1),expected);
});

test('index : plusieurs résultats partageant une URL restent distincts après mon action',()=>{
 const row=id=>({id,url:'/documents',titre:'Document '+id,_terms:{titre:'Document '+id}});
 const group=rows=>({groupes:[{categorie:'document',resultats:rows}]});
 const base=group([row(1),row(2),row(3)]);
 const before=group([row(4),row(1),row(2),row(3)]);
 const after=group([row(5),row(4),row(1),row(2),row(3)]);
 const result=merge.json(base,before,after).groupes[0].resultats;
 assert.deepEqual(result.map(row=>row.id),[5,1,2,3]);
 assert.equal(query.search([{categorie:'document',resultats:result}],'Document',Infinity).total,4);
});
