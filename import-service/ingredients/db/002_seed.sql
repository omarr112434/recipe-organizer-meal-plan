-- Starter data for the ingredients database. Run as neondb_owner after 001_init.sql.
-- Safe to run again: existing rows are left as they are (ON CONFLICT DO NOTHING).
-- All 32 ingredient ids used by the Meal Plan sample recipes are included, so they line up.

BEGIN;

-- ----------------------------------------------------------------------------- units
-- to_base: grams (weight), millilitres (volume), pieces (count). Same numbers as the Meal Plan service.
INSERT INTO units (code, kind, to_base, spellings) VALUES
  ('',       'count',  1,        '{piece,pieces,pc,pcs,whole,item,items}'),
  ('g',      'weight', 1,        '{gram,grams,gr,grs,gm}'),
  ('kg',     'weight', 1000,     '{kilogram,kilograms,kgs,kilo,kilos}'),
  ('oz',     'weight', 28.3495,  '{ounce,ounces}'),
  ('lb',     'weight', 453.592,  '{pound,pounds,lbs}'),
  ('ml',     'volume', 1,        '{milliliter,milliliters,millilitre,millilitres,mls}'),
  ('l',      'volume', 1000,     '{liter,liters,litre,litres,ltr}'),
  ('tsp',    'volume', 4.92892,  '{teaspoon,teaspoons,tsps}'),
  ('tbsp',   'volume', 14.7868,  '{tablespoon,tablespoons,tbs,tbsps,tbl,tbls}'),
  ('cup',    'volume', 236.588,  '{cups,c}'),
  ('clove',  'other',  NULL,     '{cloves}'),
  ('can',    'other',  NULL,     '{cans,tin,tins}'),
  ('pinch',  'other',  NULL,     '{pinches}'),
  ('slice',  'other',  NULL,     '{slices}'),
  ('bunch',  'other',  NULL,     '{bunches}'),
  ('handful','other',  NULL,     '{handfuls}'),
  ('dash',   'other',  NULL,     '{dashes}'),
  ('sprig',  'other',  NULL,     '{sprigs}'),
  ('packet', 'other',  NULL,     '{packets,pack,packs,package,packages}')
ON CONFLICT (code) DO NOTHING;

-- ----------------------------------------------------------------------------- ingredients + aliases
-- (id, name, default unit, category, other names)
WITH seed (id, name, default_unit, category, aliases) AS (VALUES
  -- the 32 ids used by the Meal Plan sample recipes
  ('ing-baking-powder',  'Baking powder',     'tsp',  'baking',    '{baking powders}'),
  ('ing-brown-lentils',  'Brown lentils',     'g',    'legume',    '{brown lentil,lentils brown}'),
  ('ing-butter',         'Butter',            'g',    'dairy',     '{unsalted butter,salted butter}'),
  ('ing-carrot',         'Carrot',            '',     'vegetable', '{carrots}'),
  ('ing-cheddar',        'Cheddar',           'g',    'dairy',     '{cheddar cheese}'),
  ('ing-chicken-breast', 'Chicken breast',    'g',    'meat',      '{chicken breasts,boneless chicken breast,chicken fillet,chicken fillets}'),
  ('ing-cucumber',       'Cucumber',          '',     'vegetable', '{cucumbers}'),
  ('ing-cumin',          'Cumin',             'tsp',  'spice',     '{ground cumin,cumin powder}'),
  ('ing-egg',            'Egg',               '',     'egg',       '{eggs,large egg,large eggs}'),
  ('ing-fava-beans',     'Fava beans',        'g',    'legume',    '{fava bean,foul,ful medames,broad beans}'),
  ('ing-feta',           'Feta',              'g',    'dairy',     '{feta cheese}'),
  ('ing-flour',          'Flour',             'g',    'baking',    '{all purpose flour,all-purpose flour,plain flour,white flour}'),
  ('ing-garlic',         'Garlic',            'clove','vegetable', '{garlic clove,garlic cloves}'),
  ('ing-green-pepper',   'Green pepper',      '',     'vegetable', '{green peppers,green bell pepper,green capsicum}'),
  ('ing-lemon',          'Lemon',             '',     'fruit',     '{lemons}'),
  ('ing-macaroni',       'Macaroni',          'g',    'pasta',     '{elbow macaroni}'),
  ('ing-milk',           'Milk',              'ml',   'dairy',     '{whole milk,full fat milk,skimmed milk}'),
  ('ing-minced-beef',    'Minced beef',       'g',    'meat',      '{ground beef,beef mince,minced meat}'),
  ('ing-oil',            'Oil',               'tbsp', 'oil',       '{vegetable oil,cooking oil,sunflower oil,canola oil}'),
  ('ing-olive-oil',      'Olive oil',         'tbsp', 'oil',       '{extra virgin olive oil,evoo}'),
  ('ing-olives',         'Olives',            'g',    'fruit',     '{olive,black olives,green olives}'),
  ('ing-onion',          'Onion',             '',     'vegetable', '{onions,yellow onion,brown onion,white onion}'),
  ('ing-penne',          'Penne',             'g',    'pasta',     '{penne pasta}'),
  ('ing-pita',           'Pita bread',        '',     'bread',     '{pita,pitta,pitta bread,pita breads}'),
  ('ing-red-lentils',    'Red lentils',       'g',    'legume',    '{red lentil,split red lentils}'),
  ('ing-rice',           'Rice',              'g',    'grain',     '{white rice,long grain rice,basmati rice}'),
  ('ing-salt',           'Salt',              'tsp',  'spice',     '{sea salt,table salt,kosher salt}'),
  ('ing-sugar',          'Sugar',             'g',    'sweetener', '{white sugar,granulated sugar,caster sugar}'),
  ('ing-tomato',         'Tomato',            '',     'vegetable', '{tomatoes}'),
  ('ing-tomato-sauce',   'Tomato sauce',      'ml',   'sauce',     '{passata,tomato puree,tomato passata}'),
  ('ing-vinegar',        'Vinegar',           'tbsp', 'sauce',     '{white vinegar,distilled vinegar}'),
  ('ing-yogurt',         'Yogurt',            'g',    'dairy',     '{yoghurt,plain yogurt,greek yogurt}'),
  -- vegetables
  ('ing-potato',         'Potato',            '',     'vegetable', '{potatoes}'),
  ('ing-sweet-potato',   'Sweet potato',      '',     'vegetable', '{sweet potatoes}'),
  ('ing-red-onion',      'Red onion',         '',     'vegetable', '{red onions,purple onion}'),
  ('ing-spring-onion',   'Spring onion',      '',     'vegetable', '{spring onions,green onion,green onions,scallion,scallions}'),
  ('ing-red-pepper',     'Red pepper',        '',     'vegetable', '{red peppers,red bell pepper,red capsicum}'),
  ('ing-chili',          'Chili',             '',     'vegetable', '{chilli,chillies,chilies,green chili,red chili}'),
  ('ing-zucchini',       'Zucchini',          '',     'vegetable', '{zucchinis,courgette,courgettes}'),
  ('ing-eggplant',       'Eggplant',          '',     'vegetable', '{eggplants,aubergine,aubergines}'),
  ('ing-spinach',        'Spinach',           'g',    'vegetable', '{baby spinach}'),
  ('ing-lettuce',        'Lettuce',           '',     'vegetable', '{romaine lettuce,iceberg lettuce}'),
  ('ing-cabbage',        'Cabbage',           '',     'vegetable', '{white cabbage,red cabbage}'),
  ('ing-broccoli',       'Broccoli',          'g',    'vegetable', '{broccoli florets}'),
  ('ing-cauliflower',    'Cauliflower',       'g',    'vegetable', '{cauliflower florets}'),
  ('ing-mushroom',       'Mushrooms',         'g',    'vegetable', '{mushroom,button mushrooms,white mushrooms}'),
  ('ing-peas',           'Peas',              'g',    'vegetable', '{green peas}'),
  ('ing-corn',           'Corn',              'g',    'vegetable', '{sweetcorn,sweet corn,corn kernels}'),
  ('ing-celery',         'Celery',            '',     'vegetable', '{celery stick,celery sticks}'),
  ('ing-ginger',         'Ginger',            'g',    'vegetable', '{ginger root}'),
  -- fruit
  ('ing-apple',          'Apple',             '',     'fruit',     '{apples}'),
  ('ing-banana',         'Banana',            '',     'fruit',     '{bananas}'),
  ('ing-orange',         'Orange',            '',     'fruit',     '{oranges}'),
  ('ing-lime',           'Lime',              '',     'fruit',     '{limes}'),
  ('ing-avocado',        'Avocado',           '',     'fruit',     '{avocados}'),
  ('ing-strawberry',     'Strawberries',      'g',    'fruit',     '{strawberry}'),
  ('ing-raisins',        'Raisins',           'g',    'fruit',     '{raisin,sultanas}'),
  ('ing-dates',          'Dates',             'g',    'fruit',     '{date,medjool dates}'),
  -- meat and fish
  ('ing-chicken-thigh',  'Chicken thigh',     'g',    'meat',      '{chicken thighs}'),
  ('ing-whole-chicken',  'Whole chicken',     '',     'meat',      '{chicken}'),
  ('ing-beef',           'Beef',              'g',    'meat',      '{beef steak,stewing beef,beef cubes}'),
  ('ing-lamb',           'Lamb',              'g',    'meat',      '{lamb meat,lamb cubes}'),
  ('ing-turkey',         'Turkey',            'g',    'meat',      '{turkey breast}'),
  ('ing-salmon',         'Salmon',            'g',    'fish',      '{salmon fillet,salmon fillets}'),
  ('ing-tuna',           'Tuna',              'can',  'fish',      '{canned tuna,tuna chunks}'),
  ('ing-shrimp',         'Shrimp',            'g',    'fish',      '{prawns,prawn,shrimps}'),
  ('ing-white-fish',     'White fish',        'g',    'fish',      '{cod,tilapia,white fish fillets}'),
  -- dairy
  ('ing-cream',          'Cream',             'ml',   'dairy',     '{heavy cream,double cream,cooking cream,whipping cream}'),
  ('ing-mozzarella',     'Mozzarella',        'g',    'dairy',     '{mozzarella cheese}'),
  ('ing-parmesan',       'Parmesan',          'g',    'dairy',     '{parmesan cheese,parmigiano}'),
  ('ing-cream-cheese',   'Cream cheese',      'g',    'dairy',     '{soft cheese}'),
  -- grains, pasta, bread
  ('ing-spaghetti',      'Spaghetti',         'g',    'pasta',     '{spaghetti pasta}'),
  ('ing-noodles',        'Noodles',           'g',    'pasta',     '{egg noodles,rice noodles}'),
  ('ing-bulgur',         'Bulgur',            'g',    'grain',     '{bulgur wheat,burghul}'),
  ('ing-couscous',       'Couscous',          'g',    'grain',     '{cous cous}'),
  ('ing-oats',           'Oats',              'g',    'grain',     '{rolled oats,porridge oats,oatmeal}'),
  ('ing-bread',          'Bread',             'slice','bread',     '{white bread,brown bread,bread slices}'),
  ('ing-breadcrumbs',    'Breadcrumbs',       'g',    'bread',     '{bread crumbs,panko}'),
  ('ing-tortilla',       'Tortilla',          '',     'bread',     '{tortillas,wrap,wraps,flatbread}'),
  -- legumes and nuts
  ('ing-chickpeas',      'Chickpeas',         'g',    'legume',    '{chickpea,garbanzo beans}'),
  ('ing-kidney-beans',   'Kidney beans',      'g',    'legume',    '{red kidney beans}'),
  ('ing-white-beans',    'White beans',       'g',    'legume',    '{cannellini beans,navy beans}'),
  ('ing-almonds',        'Almonds',           'g',    'nut',       '{almond}'),
  ('ing-walnuts',        'Walnuts',           'g',    'nut',       '{walnut}'),
  ('ing-peanut-butter',  'Peanut butter',     'tbsp', 'nut',       '{peanut paste}'),
  ('ing-tahini',         'Tahini',            'tbsp', 'sauce',     '{tahina,sesame paste}'),
  -- herbs and spices
  ('ing-parsley',        'Parsley',           'bunch','herb',      '{flat leaf parsley}'),
  ('ing-coriander',      'Coriander',         'bunch','herb',      '{cilantro}'),
  ('ing-mint',           'Mint',              'bunch','herb',      '{mint leaves}'),
  ('ing-basil',          'Basil',             'bunch','herb',      '{basil leaves}'),
  ('ing-black-pepper',   'Black pepper',      'tsp',  'spice',     '{pepper,ground black pepper}'),
  ('ing-paprika',        'Paprika',           'tsp',  'spice',     '{sweet paprika,smoked paprika}'),
  ('ing-turmeric',       'Turmeric',          'tsp',  'spice',     '{ground turmeric}'),
  ('ing-cinnamon',       'Cinnamon',          'tsp',  'spice',     '{ground cinnamon,cinnamon powder}'),
  ('ing-chili-powder',   'Chili powder',      'tsp',  'spice',     '{chilli powder,cayenne,cayenne pepper}'),
  ('ing-celery-seed',    'Celery seed',       'tsp',  'spice',     '{celery seeds}'),
  ('ing-oregano',        'Oregano',           'tsp',  'herb',      '{}'),
  ('ing-bay-leaf',       'Bay leaf',          '',     'herb',      '{bay leaves}'),
  -- sauces, baking, sweeteners, drinks
  ('ing-tomato-paste',   'Tomato paste',      'tbsp', 'sauce',     '{tomato concentrate}'),
  ('ing-soy-sauce',      'Soy sauce',         'tbsp', 'sauce',     '{light soy sauce,dark soy sauce}'),
  ('ing-mayonnaise',     'Mayonnaise',        'tbsp', 'sauce',     '{mayo}'),
  ('ing-ketchup',        'Ketchup',           'tbsp', 'sauce',     '{tomato ketchup}'),
  ('ing-mustard',        'Mustard',           'tsp',  'sauce',     '{dijon mustard,yellow mustard}'),
  ('ing-honey',          'Honey',             'tbsp', 'sweetener', '{runny honey}'),
  ('ing-brown-sugar',    'Brown sugar',       'g',    'sweetener', '{light brown sugar,dark brown sugar}'),
  ('ing-baking-soda',    'Baking soda',       'tsp',  'baking',    '{bicarbonate of soda,bicarb,sodium bicarbonate}'),
  ('ing-yeast',          'Yeast',             'g',    'baking',    '{dry yeast,instant yeast}'),
  ('ing-vanilla',        'Vanilla extract',   'tsp',  'baking',    '{vanilla,vanilla essence}'),
  ('ing-cocoa',          'Cocoa powder',      'tbsp', 'baking',    '{cocoa,unsweetened cocoa}'),
  ('ing-chocolate',      'Chocolate',         'g',    'baking',    '{dark chocolate,milk chocolate,chocolate chips}'),
  ('ing-pie-crust',      'Pie crust',         '',     'baking',    '{pie crusts,pastry,pie dough,pie shell,shortcrust pastry}'),
  ('ing-water',          'Water',             'ml',   'drink',     '{cold water,warm water,hot water}'),
  ('ing-stock',          'Stock',             'ml',   'sauce',     '{chicken stock,vegetable stock,beef stock,broth}')
),
inserted AS (
  INSERT INTO ingredients (id, name, default_unit, category)
  SELECT id, name, default_unit, category FROM seed
  ON CONFLICT (id) DO NOTHING
  RETURNING id
)
INSERT INTO ingredient_aliases (ingredient_id, alias)
SELECT s.id, a.alias
FROM seed s CROSS JOIN LATERAL unnest(s.aliases::text[]) AS a(alias)
ON CONFLICT (alias) DO NOTHING;

COMMIT;
